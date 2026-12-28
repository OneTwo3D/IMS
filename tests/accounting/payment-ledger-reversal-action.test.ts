import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { matchesWhere } from '@/tests/helpers/shopping-sync-log-fake'

// o3d-1vuv — deletePayment's fail-closed ledger check, and reverseLedgerPayment, the remedy that
// makes the refusal reachable.
//
// THE PROPERTY UNDER TEST, in one line: IMS never removes a local receipt while a real ledger still
// holds the payment, and never accepts an operator's word that it does not.
//
// Every refusal is asserted on its SPECIFIC code. "The delete failed" and "Xero says payment PAY-9
// is still AUTHORISED" send an operator to two completely different places.

class ForbiddenError extends Error {}
class FreshAuthRequiredError extends Error {
  readonly code = 'fresh_auth_required'
  readonly reason = 'stale'
}

type SyncRow = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  errorMessage: string | null
  payload: unknown
  /** o3d-f709: the ledger-standing columns; absent in the double reads as null, as an untouched row does. */
  settlementBasis?: string | null
  abandonedBeforeRemoteCall?: boolean | null
  /** Claim count; 0 = never claimed. Defaulted by `syncRow`. */
  attemptRevision?: number
  /** The canonical never-attempted record; `syncRow` defaults to a row created in custody that never attempted. */
  remoteAttemptedAt?: Date | null
  attemptStampingCustodyAt?: Date | null
}

/**
 * `amount` is `number | string` on purpose: the column is `Decimal(18, 4)` and Prisma hands back a
 * Decimal, not a double. A double is what a naive test would use, and it would never notice that
 * `100.0000` and `100` have to compare equal while `100.004` and `100` must not.
 */
type PaymentRow = { id: string; orderId: string; refundId: string | null; amount: number | string; currency: string }

const state = {
  permissions: new Set<string>(['sales.refund']),
  freshAuthFails: false,
  order: { id: 'order-1', orderNumber: 'SO-1001', externalOrderNumber: null as string | null, currency: 'GBP', totalForeign: 100 as number | string, status: 'SHIPPED', paidAt: null as Date | null, accountingInvoiceId: 'INV-abc' as string | null },
  payments: [] as PaymentRow[],
  syncRows: [] as SyncRow[],
  activity: [] as Array<Record<string, unknown>>,
  /**
   * Every `where` the production code asked accountingSyncLog for. Recorded because the
   * classification is only half the guard: a status the QUERY does not ask for is invisible to the
   * classifier and reads as "no registration exists", so the query has to be asserted on directly.
   */
  registrationQueries: [] as Array<Record<string, unknown>>,
  /** Xero's answer per PaymentID. Absent => the GET fails. */
  xeroPayments: new Map<string, string>(),
  /**
   * The REST of what Xero returns for a payment — the parts an operator-supplied reference has to be
   * checked against. Defaulted to "on this order's invoice, for this receipt's amount", because that
   * is the ordinary case; a test that wants a payment on somebody else's invoice says so here.
   *
   * `omit` models an `ok` response carrying no payment at all, which is neither an error nor an
   * answer — and must not be read as one.
   */
  xeroPaymentDetails: new Map<string, { invoiceId?: string | null; amount?: number | null; currency?: string | null; omit?: boolean }>(),
  xeroError: null as string | null,
  /**
   * What the INVOICE says is still standing on it — the fourth fact an operator-supplied reference
   * has to clear (Codex round 3, finding 2). Defaulted to an invoice carrying nothing, because the
   * ordinary case is a payment that has been reversed and an invoice with nothing left on it.
   *
   * `null` models a response with NO payment list at all, which is a question unanswered rather than
   * an answer of "nothing" — a double that always sent `[]` could not tell those apart.
   */
  xeroInvoicePayments: [] as Array<{ PaymentID?: string; Amount?: number | null }> | null,
  /**
   * THE UNIT every amount on that invoice is denominated in, because a Xero payment has none of its
   * own — it is an amount in ITS INVOICE'S currency. Defaulted to the order's own GBP, which is the
   * ordinary case; `null` models an invoice that states no currency at all, which is a fact the
   * ledger did not supply rather than a licence to assume the base currency.
   */
  xeroInvoiceCurrency: 'GBP' as string | null,
  /** The invoice GET fails while the payment GET succeeds — they are separate calls and can fail apart. */
  xeroInvoiceError: null as string | null,
  /** An `ok` response listing no invoice at all. */
  xeroInvoiceMissing: false,
  xeroCalls: [] as string[],
  /** The durable shadow records (outbound_shadow_writes) the fake `$queryRaw` answers with, whatever was asked. */
  durableShadows: [] as Array<{ id: string }>,
  /** The values every durable-shadow query bound, to assert the question named this order and this payment. */
  durableQueryValues: [] as unknown[][],
  /**
   * o3d-h9pb: a RAW response body for the Payments/{id} or Invoices/{id} GET, served exactly as given
   * (including null and non-objects). `served` counts how many times one was handed out, so an arm can
   * assert that the shape it meant to test really reached the production code.
   */
  xeroRaw: {} as { payment?: { body: unknown }; invoice?: { body: unknown } },
  xeroRawServed: 0,
  /** Runs once inside the transaction, right after the order lock, to move the world under the write. */
  mutateUnderLock: null as (() => void) | null,
  /**
   * Runs once immediately AFTER the registrations are read — the only window in which the
   * compare-and-swap on the retirement can miss. mutateUnderLock fires before that read, so it
   * exercises the ledger-hold branch instead and cannot reach this one.
   */
  mutateAfterRegistrationRead: null as (() => void) | null,
}

/**
 * o3d-f709 / M15: the shared evaluator. The registration read now carries `UNPROVEN_CANCELLED_WHERE`
 * (nested AND / OR / `not`), which this file's own three-operator evaluator could not read; the shared
 * one handles AND / OR / NOT and THROWS on an operator it does not implement, which is the property
 * the local copy was written to have.
 */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return matchesWhere(row, where)
}

function project<T extends Record<string, unknown>>(row: T, select?: Record<string, boolean>) {
  if (!select) return { ...row }
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]))
}

function makeClient() {
  return {
    salesOrderPaidEvent: { create: async () => ({}) },
    returnCase: { findMany: async () => [] },
    // No "Refund in WooCommerce" task is open: deleting a refund payment has none to revise.
    wmsOperatorTask: { findMany: async () => [] },
    salesOrder: {
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) =>
        where.id === state.order.id ? project(state.order as unknown as Record<string, unknown>, select) : null,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        if ('paidAt' in data) state.order.paidAt = data.paidAt as Date | null
        return state.order
      },
    },
    payment: {
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
        const row = state.payments.find((p) => p.id === where.id)
        return row ? project(row as unknown as Record<string, unknown>, select) : null
      },
      findMany: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
        state.payments
          .filter((p) => matches(p as unknown as Record<string, unknown>, where))
          .map((p) => project(p as unknown as Record<string, unknown>, select)),
      delete: async ({ where }: { where: { id: string } }) => {
        const index = state.payments.findIndex((p) => p.id === where.id)
        if (index < 0) throw new Error('payment not found')
        return state.payments.splice(index, 1)[0]
      },
    },
    accountingSyncLog: {
      findMany: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        state.registrationQueries.push(where)
        const rows = state.syncRows
          .filter((r) => matches(r as unknown as Record<string, unknown>, where))
          .map((r) => project(r as unknown as Record<string, unknown>, select))
        if (state.mutateAfterRegistrationRead) {
          const mutate = state.mutateAfterRegistrationRead
          state.mutateAfterRegistrationRead = null
          mutate()
        }
        return rows
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hits = state.syncRows.filter((r) => matches(r as unknown as Record<string, unknown>, where))
        for (const hit of hits) {
          for (const [key, value] of Object.entries(data)) {
            // Prisma's atomic `{ increment: n }`, which the reversal uses to advance the attempt fence.
            if (value !== null && typeof value === 'object' && 'increment' in (value as object)) {
              const record = hit as unknown as Record<string, number>
              record[key] = (record[key] ?? 0) + Number((value as { increment: number }).increment)
            } else {
              (hit as unknown as Record<string, unknown>)[key] = value
            }
          }
        }
        return { count: hits.length }
      },
    },
    $executeRaw: async () => 1,
    // The order lock answers with the order id; findDurableShadowRecords (outbound_shadow_writes) answers with the configured shadow records
    // (the SQL filter itself is proved in tests/db).
    $queryRaw: async (query?: { sql?: string; values?: unknown[] }) => {
      if (typeof query?.sql === 'string' && query.sql.includes('outbound_shadow_writes')) {
        state.durableQueryValues.push([...(query.values ?? [])])
        return state.durableShadows.map((record) => ({ id: record.id, operation: 'sales.payment', subject_type: 'SalesOrder', subject_id: 'order-1', occurrences: 1 }))
      }
      return [{ id: state.order.id }]
    },
  }
}

const client = makeClient()

mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => ({ user: { id: 'op-1', role: 'ADMIN' } }),
    requirePermission: async (permission: string) => {
      if (!state.permissions.has(permission)) throw new ForbiddenError(`Forbidden: missing permission ${permission}`)
      return { user: { id: 'op-1', role: 'ADMIN' } }
    },
    requireFreshPermission: async (permission: string) => {
      if (!state.permissions.has(permission)) throw new ForbiddenError(`Forbidden: missing permission ${permission}`)
      if (state.freshAuthFails) throw new FreshAuthRequiredError('Re-authentication required')
      return { user: { id: 'op-1', role: 'ADMIN' } }
    },
    freshAuthFailureResult: (error: unknown) =>
      error instanceof FreshAuthRequiredError
        ? { success: false, error: 'Re-authentication required', code: 'fresh_auth_required', reason: 'stale' }
        : null,
  },
})

mock.module('@/lib/db', {
  namedExports: {
    db: {
      ...client,
      // ROLLBACK IS REAL: the point of moving the ledger check inside the transaction is that a
      // refusal leaves NOTHING written, and a double that just runs the callback cannot tell the
      // difference.
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const snapshot = {
          payments: state.payments.map((p) => ({ ...p })),
          syncRows: state.syncRows.map((r) => ({ ...r })),
          paidAt: state.order.paidAt,
        }
        try {
          // A RETURN commits, exactly as Prisma does. That is deliberate and load-bearing: a refusal
          // that returns after a partial write must be visible as the half-write it is, so the
          // production code has to THROW to roll back. Restoring on a returned error here would have
          // hidden precisely that bug.
          return await fn(client)
        } catch (error) {
          state.payments = snapshot.payments
          state.syncRows = snapshot.syncRows
          state.order.paidAt = snapshot.paidAt
          throw error
        }
      },
    },
  },
})

mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async (path: string) => {
      state.xeroCalls.push(path)
      if (path.startsWith('Invoices/') && state.xeroRaw.invoice) {
        state.xeroRawServed += 1
        return { ok: true, status: 200, data: state.xeroRaw.invoice.body }
      }
      if (path.startsWith('Payments/') && state.xeroRaw.payment) {
        state.xeroRawServed += 1
        return { ok: true, status: 200, data: state.xeroRaw.payment.body }
      }
      if (path.startsWith('Invoices/')) {
        if (state.xeroInvoiceError) return { ok: false, status: 0, error: state.xeroInvoiceError }
        if (state.xeroInvoiceMissing) return { ok: true, status: 200, data: { Invoices: [] } }
        const invoiceId = decodeURIComponent(path.replace('Invoices/', ''))
        return {
          ok: true,
          status: 200,
          data: {
            Invoices: [{
              InvoiceID: invoiceId,
              ...(state.xeroInvoiceCurrency === null ? {} : { CurrencyCode: state.xeroInvoiceCurrency }),
              ...(state.xeroInvoicePayments === null ? {} : {
                Payments: state.xeroInvoicePayments.map((entry) => ({
                  ...(entry.PaymentID === undefined ? {} : { PaymentID: entry.PaymentID }),
                  ...(entry.Amount === null || entry.Amount === undefined ? {} : { Amount: entry.Amount }),
                })),
              }),
            }],
          },
        }
      }
      if (state.xeroError) return { ok: false, status: 0, error: state.xeroError }
      const id = decodeURIComponent(path.replace('Payments/', ''))
      const status = state.xeroPayments.get(id)
      if (!status) return { ok: false, status: 404, error: 'not found' }
      const detail = state.xeroPaymentDetails.get(id) ?? {}
      if (detail.omit) return { ok: true, status: 200, data: { Payments: [] } }
      const invoiceId = detail.invoiceId === undefined ? state.order.accountingInvoiceId : detail.invoiceId
      const amount = detail.amount === undefined ? 100 : detail.amount
      // The nested invoice Xero returns on a payment is an ABBREVIATED one, and whether it carries
      // CurrencyCode is not ours to decide — so the double serves it only when a test says so
      // (`currency`), and omits it otherwise. Code that required it would be untestable against the
      // response Xero actually sends; code that ignored a stated one would miss a contradiction.
      const nestedCurrency = detail.currency
      return {
        ok: true,
        status: 200,
        data: {
          Payments: [{
            PaymentID: id,
            Status: status,
            ...(amount === null ? {} : { Amount: amount }),
            ...(invoiceId === null ? {} : {
              Invoice: {
                InvoiceID: invoiceId,
                ...(nestedCurrency === undefined || nestedCurrency === null ? {} : { CurrencyCode: nestedCurrency }),
              },
            }),
          }],
        },
      }
    },
  },
})

mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: Record<string, unknown>) => { state.activity.push(entry) },
  },
})

mock.module('@/lib/domain/sales/allocation-service', {
  namedExports: {
    lockSalesOrder: async () => {
      if (state.mutateUnderLock) {
        const mutate = state.mutateUnderLock
        state.mutateUnderLock = null
        mutate()
      }
    },
  },
})

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

async function loadActions() {
  const mod = await import('@/app/actions/sales')
  return { deletePayment: mod.deletePayment, reverseLedgerPayment: mod.reverseLedgerPayment }
}

function syncRow(over: Partial<SyncRow> = {}): SyncRow {
  return {
    id: 'log-1',
    connector: 'xero',
    type: 'INVOICE_PAYMENT',
    status: 'SYNCED',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    externalTransactionId: 'PAY-9',
    errorMessage: null,
    payload: { paymentId: 'pay-1' },
    attemptRevision: 0,
    remoteAttemptedAt: null,
    attemptStampingCustodyAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  }
}

function paymentStillThere() {
  return state.payments.some((p) => p.id === 'pay-1')
}

function row(id = 'log-1') {
  const found = state.syncRows.find((r) => r.id === id)
  assert.ok(found, `sync row ${id} should exist`)
  return found
}

test.beforeEach(() => {
  state.permissions = new Set(['sales.refund'])
  state.freshAuthFails = false
  state.order = { id: 'order-1', orderNumber: 'SO-1001', externalOrderNumber: null, currency: 'GBP', totalForeign: 100, status: 'SHIPPED', paidAt: new Date('2026-08-01T00:00:00.000Z'), accountingInvoiceId: 'INV-abc' }
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: 'GBP' }]
  state.syncRows = [syncRow()]
  state.activity = []
  state.registrationQueries = []
  state.xeroPayments = new Map([['PAY-9', 'AUTHORISED']])
  state.xeroPaymentDetails = new Map()
  state.xeroError = null
  state.xeroInvoicePayments = []
  state.xeroInvoiceCurrency = 'GBP'
  state.xeroInvoiceError = null
  state.xeroInvoiceMissing = false
  state.xeroCalls = []
  state.durableShadows = []
  state.durableQueryValues = []
  state.xeroRaw = {}
  state.xeroRawServed = 0
  state.mutateUnderLock = null
  state.mutateAfterRegistrationRead = null
})

// ---------------------------------------------------------------------------
// deletePayment now fails closed
// ---------------------------------------------------------------------------

test('deleting a receipt the ledger already holds is REFUSED, and nothing is written', async () => {
  const { deletePayment } = await loadActions()
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  assert.equal(result.code, 'ledger_holds_payment')
  assert.match(result.error ?? '', /payment PAY-9/)
  assert.ok(paymentStillThere(), 'the receipt must survive the refusal')
  assert.equal(row().status, 'SYNCED', 'and the registration must not be retired behind it')
  assert.notEqual(state.order.paidAt, null, 'and paidAt must not be cleared')
})

test('a FAILED registration that names a document still refuses the delete', async () => {
  // o3d-ju8t: FAILED is not proof that nothing posted. The old query did not even LOOK at FAILED
  // rows, so a payment that reached Xero and then failed its writeback was deleted here in silence.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'FAILED', externalTransactionId: 'PAY-9' })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.code, 'ledger_holds_payment')
  assert.ok(paymentStillThere())
})

test('a FAILED registration with NO document id refuses the delete — a failure is not proof', async () => {
  // THE DEFECT. A FAILED row carrying no document id used to satisfy no branch of the split at all,
  // so it was classified as nothing, the delete proceeded, and the receipt disappeared while a
  // payment the attempt may well have created stayed in Xero. The processor POSTS BEFORE IT
  // PERSISTS, so this row is precisely the shape of "we called Xero and never learned what
  // happened" — a timeout, a dropped response, a worker killed mid-call.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  // Its OWN code, not the ledger-hold one: the remedies differ, and the ledger-hold remedy (the
  // verified reversal) cannot run without a document id.
  assert.equal(result.code, 'registration_attempt_undecided')
  assert.match(result.error ?? '', /A failure is not proof that nothing was posted/)
  assert.match(result.error ?? '', /log-7/)
  assert.ok(paymentStillThere(), 'the receipt must survive an attempt nobody can account for')
  assert.equal(row('log-7').status, 'FAILED', 'and the failed entry is left exactly as it was')
  assert.notEqual(state.order.paidAt, null, 'and paidAt must not be cleared')
})

test('a FAILED registration is READ at all — the query, not just the classification', async () => {
  // The failure mode this pins is silent: a status the query omits never reaches the classifier and
  // is indistinguishable from "there is no registration", which is the permissive answer. Widening
  // the classifier without widening the query would leave the receipt deletable exactly as before,
  // and every classifier-level test would still pass.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  await deletePayment('pay-1', 'order-1')
  const readWithStatus = state.registrationQueries.some((where) => {
    const branches = (where.OR ?? []) as Array<Record<string, unknown>>
    return branches.some((branch) => {
      const status = branch.status as { in?: unknown[] } | undefined
      return Array.isArray(status?.in) && status.in.includes('FAILED')
    })
  })
  assert.ok(readWithStatus, 'the registration query must ask for FAILED rows, not only rows with a document id')
})

test('a CANCELLED registration carrying the pre-call stamp still lets the receipt go; the same row UNSTAMPED refuses', async () => {
  // The boundary of the change. Widening FAILED must not sweep up the rows IMS retired WITH proof. Rows retired
  // without the stamp (before the writers stamped it) prove nothing and now read UNDECIDED.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.ok(!paymentStillThere())
})

test('a shadowed payment whose sync row has EXPIRED still refuses the delete: the durable shadow is read as an undecided registration', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = []
  state.durableShadows = [{ id: 'shadow-1' }]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  assert.equal(result.code, 'registration_attempt_undecided')
  assert.ok(paymentStillThere(), 'the receipt must survive: the incumbent may have registered it')
  // The question named this order and this payment, so another payment of the order is not blocked by it.
  const asked = state.durableQueryValues.flat()
  assert.ok(asked.includes('order-1') && asked.includes('pay-1') && asked.includes('INVOICE_PAYMENT'), `durable query values: ${JSON.stringify(asked)}`)
})

test('no durable shadow and no sync row: the receipt goes (isolating arm of the durable-shadow case)', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = []
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.ok(!paymentStillThere())
})

test('the identical CANCELLED registration WITHOUT the pre-call stamp refuses the delete (isolating arm)', async () => {
  const { deletePayment } = await loadActions()
  // `abandonedBeforeRemoteCall: null` is what an untouched column holds; the double reads an absent property differently.
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null })]
  const refused = await deletePayment('pay-1', 'order-1')
  assert.equal(refused.success, false)
  assert.equal(refused.code, 'registration_attempt_undecided')
  assert.ok(paymentStillThere())
})

test('[o3d-f709 M15, C1] a CANCELLED registration an operator settled NOT_POSTED REFUSES the delete - it is read, and it is UNDECIDED', async () => {
  // THE FLIP. An operator's NOT_POSTED used to free the receipt; it is a person's word about a ledger
  // IMS never read, so deletePayment refuses (and the row has to be READ for that to be possible: it
  // has no id and is in no readable status).
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'OPERATOR_ASSERTION' })]
  console.log(`# precondition M15 delete: ${JSON.stringify(state.syncRows[0])}`)
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  assert.equal(result.code, 'registration_attempt_undecided')
  assert.ok(paymentStillThere(), 'the receipt was NOT deleted')
  assert.match(result.error ?? '', /settled one of these entries as "not posted"/)
  // ISOLATING ARM: the identical row without the assertion lets it go (previous test), so the refusal
  // is the assertion's.
})

test('a receipt with only a queued registration deletes, retiring it in the SAME transaction', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.ok(!paymentStillThere())
  assert.equal(row().status, 'CANCELLED')
  assert.match(row().errorMessage ?? '', /Retired: the local payment it registered was deleted/)
  assert.equal(row().abandonedBeforeRemoteCall, true, 'the retirement records the pre-call proof in the same UPDATE')
  assert.equal(state.order.paidAt, null, 'the order is no longer fully paid')
})

test('a LEGACY queued registration (revision 0 but no record that no attempt was made, e.g. a revived attempted row) is not stamped or retired', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null, attemptRevision: 0, attemptStampingCustodyAt: null })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  assert.equal(result.code, 'registration_attempt_undecided')
  assert.ok(paymentStillThere())
  assert.equal(row().status, 'PENDING')
  assert.notEqual(row().abandonedBeforeRemoteCall, true)
  // and an attempted row that was revived to PENDING at revision 0 (attempt stamp present) is no different
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null, attemptRevision: 0, remoteAttemptedAt: new Date('2026-02-01T00:00:00Z') })]
  const revived = await deletePayment('pay-1', 'order-1')
  assert.equal(revived.code, 'registration_attempt_undecided')
  assert.notEqual(row().abandonedBeforeRemoteCall, true)
})

test('the refusal wording is chosen from status and basis: unstamped cancellation and requeued attempt do not claim FAILED or an operator assertion', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null })]
  const cancelled = await deletePayment('pay-1', 'order-1')
  assert.doesNotMatch(cancelled.error ?? '', /recorded as FAILED/)
  assert.doesNotMatch(cancelled.error ?? '', /operator settled/)
  assert.match(cancelled.error ?? '', /retired \(cancelled\) without any record/)
  // A retired entry is not retried by anything: the text must not send the operator to a retry that does not exist.
  assert.doesNotMatch(cancelled.error ?? '', /retry the registration under Sync/)
  assert.match(cancelled.error ?? '', /a retired entry cannot be retried/)
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null, attemptRevision: 3 })]
  const requeued = await deletePayment('pay-1', 'order-1')
  assert.doesNotMatch(requeued.error ?? '', /recorded as FAILED/)
  assert.doesNotMatch(requeued.error ?? '', /operator settled/)
  assert.match(requeued.error ?? '', /still queued/)
  assert.match(requeued.error ?? '', /retry the registration under Sync/)
})

test('a claim + retry between the Xero check and the commit aborts a VERIFIED reversal and keeps the receipt', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-1', status: 'SYNCED', externalTransactionId: 'PAY-9', attemptRevision: 1 })]
  state.xeroPayments.set('PAY-9', 'DELETED')
  // Same status and same id, newer attempt: only the revision tells them apart.
  state.mutateUnderLock = () => { row('log-1').attemptRevision = 2 }
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  assert.equal(row('log-1').status, 'SYNCED')
  assert.equal(row('log-1').attemptRevision, 1, 'the transaction rolled back, taking the simulated claim with it, and wrote no decision')
})

test('a claim + retry between the Xero check and the commit aborts an ASSERTED reversal and keeps the receipt', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null, attemptRevision: 1 })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.mutateUnderLock = () => { row('log-7').attemptRevision = 2 }
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('a successful reversal records its decision by advancing the attempt revision', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-1', status: 'SYNCED', externalTransactionId: 'PAY-9', attemptRevision: 1 })]
  state.xeroPayments.set('PAY-9', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.equal(row('log-1').status, 'CANCELLED')
  assert.equal(row('log-1').attemptRevision, 2)
})

test('a queued registration that was CLAIMED once (attemptRevision > 0) is not retired: the delete refuses and nothing is stamped', async () => {
  // PENDING again after a failed attempt: the remote call may have posted. Stamping it would forge the proof.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null, attemptRevision: 2 })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, false)
  assert.equal(result.code, 'registration_attempt_undecided')
  assert.match(result.error ?? '', /still queued/)
  assert.ok(paymentStillThere())
  assert.equal(row().status, 'PENDING')
  assert.notEqual(row().abandonedBeforeRemoteCall, true)
})

test('a registration claimed by a worker mid-delete ABORTS the delete instead of stranding it', async () => {
  // THE WINDOW the old code could only report on AFTERWARDS, once the receipt was already gone: the
  // row is PENDING when it is read and PROCESSING by the time the retirement runs, so the
  // compare-and-swap misses and the whole delete must be abandoned.
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null })]
  state.mutateAfterRegistrationRead = () => { state.syncRows[0].status = 'PROCESSING' }
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.code, 'registration_in_flight')
  assert.ok(paymentStillThere(), 'the receipt must survive a registration that moved under us')
  // Deliberately no assertion on the row's own status here: the worker's claim is simulated INSIDE
  // this transaction, so the double's rollback undoes it too. What matters — and what the sibling
  // test below pins — is that nothing this action wrote survives.
})

for (const [label, mutate] of [
  ['its attempt revision moves (claimed and put back, still PENDING)', (r: SyncRow) => { r.attemptRevision = 1 }],
  ['it acquires a document id (still PENDING)', (r: SyncRow) => { r.externalTransactionId = 'PAY-LATE' }],
  ['it records an attempt stamp (still PENDING, revision 0)', (r: SyncRow) => { r.remoteAttemptedAt = new Date('2026-03-01T00:00:00Z') }],
  ['it loses its custody record (still PENDING, revision 0)', (r: SyncRow) => { r.attemptStampingCustodyAt = null }],
] as const) {
  test(`the retirement's compare-and-swap names every fact the stamp rests on: ${label} -> the delete aborts`, async () => {
    const { deletePayment } = await loadActions()
    state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null })]
    state.mutateAfterRegistrationRead = () => { mutate(state.syncRows[0]) }
    const result = await deletePayment('pay-1', 'order-1')
    assert.equal(result.success, false)
    assert.equal(result.code, 'registration_in_flight')
    assert.ok(paymentStillThere())
  })
}

test('an ASSERTED reversal records its decision by advancing the attempt revision', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null, attemptRevision: 1 })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal(result.success, true)
  assert.equal(row('log-7').status, 'CANCELLED')
  assert.equal(row('log-7').attemptRevision, 2)
})

test('an operator-asserted NOT_POSTED refusal does not carry the unstamped-cancellation paragraph', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'OPERATOR_ASSERTION' })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.match(result.error ?? '', /operator settled/)
  assert.doesNotMatch(result.error ?? '', /retired \(cancelled\) without any record/)
})

test('a registration already claimed before the read refuses on the ledger hold instead', async () => {
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PENDING', externalTransactionId: null })]
  state.mutateUnderLock = () => { state.syncRows[0].status = 'PROCESSING' }
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.code, 'ledger_holds_payment')
  assert.ok(paymentStillThere())
})

test('a registration naming a DIFFERENT receipt never blocks this one', async () => {
  // An imported paid order carries a legitimate INVOICE_PAYMENT with no local Payment behind it, and
  // matching by amount instead of by paymentId is what used to retract it (Codex, PR #582 round 2).
  const { deletePayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'other', payload: { paymentId: 'pay-999' } })]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.equal(row('other').status, 'SYNCED', 'and the other receipt\'s registration is untouched')
})

test('a refund receipt settles a credit note, so no INVOICE_PAYMENT hold applies to it', async () => {
  const { deletePayment } = await loadActions()
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: 'refund-1', amount: 100, currency: 'GBP' }]
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true)
  assert.equal(row().status, 'SYNCED', 'the invoice registration belongs to a different receipt entirely')
})

// ---------------------------------------------------------------------------
// reverseLedgerPayment — the remedy, and its verification
// ---------------------------------------------------------------------------

test('the reversal takes a FRESH session, not merely the refund permission', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.freshAuthFails = true
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.deepEqual(result, { success: false, error: 'Re-authentication required', code: 'fresh_auth_required', reason: 'stale' })
  assert.ok(paymentStillThere())
})

test('the reversal is REFUSED while Xero still reports the payment AUTHORISED', async () => {
  const { reverseLedgerPayment } = await loadActions()
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'ledger_still_holds_payment')
  assert.match((result as { error: string }).error, /PAY-9 \(status AUTHORISED\)/)
  assert.ok(paymentStillThere(), 'an operator saying "I reversed it" does not make it so')
  assert.equal(row().status, 'SYNCED')
})

test('once Xero reports the payment DELETED, the receipt goes and the registration is retired', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments.set('PAY-9', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.deepEqual(result, { success: true })
  assert.ok(!paymentStillThere())
  assert.equal(row().status, 'CANCELLED')
  // The document id STAYS. A CANCELLED row that still names PAY-9 is a complete account of a payment
  // that existed and was undone; clearing it would erase why the reversal was ever needed.
  assert.equal(row().externalTransactionId, 'PAY-9')
  assert.match(row().errorMessage ?? '', /IMS confirmed it \(PAY-9\) was DELETED there/)
  assert.equal(state.order.paidAt, null)
  assert.equal(state.xeroCalls[0], 'Payments/PAY-9')
})

test('a Xero lookup failure refuses by that name and deletes nothing', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.xeroError = 'Not connected to Xero'
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /Not connected to Xero/)
  assert.ok(paymentStillThere())
})

test('a registration with no document id cannot be checked, so the reversal refuses', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'PROCESSING', externalTransactionId: null })]
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'unverifiable_in_flight')
  assert.equal(state.xeroCalls.length, 0)
  assert.ok(paymentStillThere())
})

test('a FAILED attempt with no document id refuses the REVERSAL too, and asks Xero nothing', async () => {
  // The remedy must not become the way round the refusal. There is no document to look up, so
  // "check and delete" could only ever delete on the operator's unchecked word — which is the exact
  // outcome the delete refusal exists to prevent.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'FAILED', externalTransactionId: null })]
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'attempt_undecided')
  assert.equal(state.xeroCalls.length, 0, 'there is nothing to ask Xero about')
  assert.ok(paymentStillThere())
  assert.notEqual(state.order.paidAt, null)
})

test('an undecided attempt is NOT reported as "the ledger holds nothing"', async () => {
  // The ordering that matters. An undecided attempt puts nothing in the ledger-hold bucket, so an
  // emptiness check reached first would answer no_ledger_hold — a confident statement of precisely
  // the fact nobody knows — and send the operator to the ordinary delete, which refuses. One
  // question must not get two contradictory answers.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ status: 'FAILED', externalTransactionId: null })]
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.notEqual((result as { code?: string }).code, 'no_ledger_hold')
})

// ---------------------------------------------------------------------------
// THE UNDECIDED ATTEMPT'S REMEDY: the operator names the payment, IMS checks it
//
// Round 1 left this branch of the remedy pointing back at the refusal it came from: "if a payment IS
// there, reverse it and delete this receipt" — and that delete refuses again, because reversing a
// payment in Xero changes nothing about a FAILED row naming no document. The way out cannot be to
// believe the operator; it is to let them supply the one fact IMS is missing (WHICH payment) and to
// go on verifying everything that follows from it.
// ---------------------------------------------------------------------------

test('an operator who NAMES the reversed payment gets it CHECKED, and only then does the receipt go', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { success: boolean }).success, true)
  assert.deepEqual(
    state.xeroCalls,
    ['Payments/PAY-42', 'Invoices/INV-abc'],
    'the reference is a place to look, and IMS looks — then asks the invoice what is still standing on it',
  )
  assert.ok(!paymentStillThere())
  assert.equal(state.order.paidAt, null)
  // THE ROW IS DECIDED, not merely retired. The id the processor never wrote down is written down
  // now, sourced and dated, so the row stops saying "an attempt, outcome unknown" for ever.
  const decided = row('log-7')
  assert.equal(decided.status, 'CANCELLED')
  assert.equal(decided.externalTransactionId, 'PAY-42')
  assert.match(decided.errorMessage ?? '', /an operator identified this failed attempt as payment PAY-42/)
  assert.match(decided.errorMessage ?? '', /invoice INV-abc/)
})

test('a named payment sitting on somebody ELSE\'s invoice is refused, and nothing is deleted', async () => {
  // Without this check the remedy degrades into "name any deleted payment in the tenant" — and a
  // Xero tenant is full of deleted payments. The reference has to name one that was on THIS invoice.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { invoiceId: 'INV-someone-else' })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_not_on_invoice')
  assert.match((result as { error: string }).error, /INV-someone-else/)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED', 'and the attempt stays undecided')
  assert.equal(row('log-7').externalTransactionId, null)
})

test('a named payment for a DIFFERENT amount is refused — an invoice can carry several', () => {
  return (async () => {
    const { reverseLedgerPayment } = await loadActions()
    state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
    state.xeroPayments.set('PAY-42', 'DELETED')
    state.xeroPaymentDetails.set('PAY-42', { amount: 40 })
    const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
    assert.equal((result as { code?: string }).code, 'asserted_payment_amount_mismatch')
    assert.match((result as { error: string }).error, /for 40 and this receipt is for 100/)
    assert.ok(paymentStillThere())
  })()
})

// ---------------------------------------------------------------------------
// AN AMOUNT IS A NUMBER AND A UNIT (Codex round 5, finding 2)
//
// Round 4 made the amount comparison exact and left it comparing decimal TEXT — which establishes
// that two numbers are the same number and nothing whatever about whether they are the same money.
// 100 GBP and 100 EUR pass it identically to two payments of 100 GBP, and passing it is one of the
// facts that permits deleting a local receipt while the ledger goes on showing the invoice settled.
//
// A Xero payment has no currency of its own — it is an amount in ITS INVOICE'S currency — so the
// unit of every figure the ledger states here is the invoice's, and the unit of the receipt is its
// own column. The invoice is asked, and a disagreement refuses.
// ---------------------------------------------------------------------------

test('a payment on an invoice in ANOTHER currency is refused, however exactly the numbers match', async () => {
  // THE DEFECT, at its most expensive. Every round-4 fact passes: PAY-42 is on this order's invoice,
  // it is for "100", it is DELETED, and nothing for 100 is standing on the invoice. But the invoice
  // is in EUR and the receipt is £100, so PAY-42 is a payment of ONE HUNDRED EUROS and has nothing to
  // do with this receipt. Accepting it retires the registration and deletes a £100 receipt on the
  // strength of a number that happens to be spelled the same way.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoiceCurrency = 'EUR'
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_currency_mismatch')
  assert.match((result as { error: string }).error, /holds the invoice for SO-1001 in EUR, and this receipt is recorded in GBP/)
  assert.ok(paymentStillThere(), 'the receipt must survive')
  assert.equal(state.order.paidAt !== null, true, 'and the order stays paid')
  assert.equal(row('log-7').status, 'FAILED', 'and the attempt stays undecided')
  assert.equal(row('log-7').externalTransactionId, null, 'and no id is written onto it')
})

test('the same currency written differently is the SAME currency, so a genuine match is not refused', async () => {
  // The other half of the check: exactness must not become pedantry here either. A ledger that
  // states `gbp` and a receipt that states `GBP` are the same money, and refusing that would be a
  // refusal with no remedy — the operator cannot change how Xero cases its currency codes.
  const { reverseLedgerPayment } = await loadActions()
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: ' gbp ' }]
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoiceCurrency = 'gbp'
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { success: boolean }).success, true)
  assert.ok(!paymentStillThere())
})

test('a payment whose OWN account of its invoice currency disagrees is refused too', async () => {
  // The invoice is the authority, but where the payment response names a currency as well it is the
  // SAME document being described twice — so the two can only agree. A ledger contradicting itself
  // about the denomination of this money is not a basis for deleting a receipt, and taking the
  // invoice's word alone would let a payment stating USD through on a GBP invoice.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { currency: 'USD' })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_currency_mismatch')
  assert.match((result as { error: string }).error, /in USD, and this receipt is recorded in GBP/)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('a payment that AGREES with its invoice about the currency is not a contradiction', async () => {
  // A response that states the currency and states it correctly must not be treated as a second,
  // stricter hurdle — the check is "everything the ledger says about this money is in the receipt's
  // currency", not "the payment must say nothing".
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { currency: 'GBP' })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { success: boolean }).success, true)
  assert.ok(!paymentStillThere())
})

test('an invoice that does not say what currency it is in cannot settle the unit, so it refuses', async () => {
  // Xero states a currency on every invoice, so this is a malformed or truncated answer — and the
  // only alternative to refusing is to ASSUME the base currency, which is precisely the assumption
  // that makes a number stand in for money. It refuses as a lookup that could not be completed.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoiceCurrency = null
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /did not say what currency that invoice is in/)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('a receipt whose OWN currency cannot be read matches nothing, and the invoice is never asked', async () => {
  // The local side can be unreadable too, and it is checked BEFORE Xero is troubled a second time:
  // an empty currency column is a fact IMS does not have, not a licence to compare the numbers
  // anyway. Same treatment as an unreadable receipt amount, for the same reason.
  const { reverseLedgerPayment } = await loadActions()
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: '' }]
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /cannot read this receipt's own currency/)
  assert.ok(paymentStillThere())
  assert.deepEqual(state.xeroCalls, ['Payments/PAY-42'], 'and the invoice is never asked')
})

// ---------------------------------------------------------------------------
// THE AMOUNT IS A FILTER, NOT AN IDENTIFIER (Codex round 3, finding 2)
// ---------------------------------------------------------------------------

test('a payment a HAIR away from this receipt\'s amount is refused, not rounded into a match', async () => {
  // THE DEFECT. Round 3 required three facts — same invoice, same amount, deleted — and compared the
  // amount with `Math.abs(ledger - receipt) > 0.005`. A tolerance on an amount admits a DIFFERENT
  // payment of a near-identical value, which is the "two payments against one invoice" case this
  // whole area exists to prevent, arrived at through the check meant to stop it. Ten pounds four
  // thousandths is not ten pounds; the ledger states amounts exactly and so does the receipt.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { amount: 100.004 })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_amount_mismatch')
  assert.match((result as { error: string }).error, /for 100\.004 and this receipt is for 100/)
  assert.ok(paymentStillThere(), 'the receipt must survive')
  assert.equal(row('log-7').status, 'FAILED', 'and the attempt stays undecided')
  assert.equal(row('log-7').externalTransactionId, null)
})

test('the same amount written differently is the SAME amount — a stored Decimal is not a double', async () => {
  // The other half of dropping the tolerance: exactness must not become pedantry. The column is
  // Decimal(18, 4), so the receipt arrives as `100.0000` while Xero states `100`. Comparing the two
  // renderings as text would refuse every genuine match, which is a refusal an operator cannot fix.
  const { reverseLedgerPayment } = await loadActions()
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: '100.0000', currency: 'GBP' }]
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { amount: 100 })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { success: boolean }).success, true)
  assert.ok(!paymentStillThere())
})

test('a receipt whose OWN amount cannot be read matches nothing, and says so', async () => {
  // The other side of the comparison can fail too. Reading an unreadable receipt amount as zero (or
  // as NaN, which compares false against everything) would either match a payment for nothing or
  // produce a mismatch message with `NaN` in it; neither is a fact, so this refuses as a lookup that
  // could not be completed and Xero is never asked about the invoice.
  const { reverseLedgerPayment } = await loadActions()
  state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 'not-a-number', currency: 'GBP' }]
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /cannot read this receipt's own amount as a plain decimal/)
  assert.ok(paymentStillThere())
  assert.deepEqual(state.xeroCalls, ['Payments/PAY-42'], 'and the invoice is never asked')
})

test('a payment for this receipt\'s amount STILL on the invoice refuses, however deleted the named one is', async () => {
  // THE CASE THE THREE FACTS CANNOT SEE, and the one that costs money. Every fact passes: PAY-42 is
  // on this invoice, it is for exactly this receipt's amount, and Xero says it is DELETED. And the
  // receipt's OWN payment — PAY-77, the same £100 — is still sitting on the invoice. Retiring the
  // registration here deletes the local receipt while the ledger goes on showing the invoice settled,
  // with nothing local left to contradict it: the exact state o3d-1vuv exists to make unreachable,
  // reached through the remedy instead of the fault.
  //
  // An amount cannot tell two payments apart. So the invoice is asked what is still standing on it,
  // and a standing payment for this amount is a refusal — IMS does not know which of the two the
  // operator's reference describes, and guessing is what deletes the wrong one.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoicePayments = [{ PaymentID: 'PAY-77', Amount: 100 }]
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_amount_ambiguous')
  assert.match((result as { error: string }).error, /STILL carries a payment for 100 \(PAY-77\)/)
  assert.match((result as { error: string }).error, /payment PAY-42 was for that same amount/)
  assert.ok(paymentStillThere(), 'the receipt must survive')
  assert.equal(state.order.paidAt !== null, true, 'and the order stays paid')
  assert.equal(row('log-7').status, 'FAILED', 'and the attempt stays undecided')
  assert.equal(row('log-7').externalTransactionId, null, 'and no id is written onto it')
})

test('a standing payment for a DIFFERENT amount is not a candidate, so the reversal proceeds', async () => {
  // The refusal above must not become "an invoice with any payment on it can never be resolved". A
  // £40 payment standing on the invoice cannot be the £100 this receipt registered, so it excludes
  // nothing and the verified reversal goes through.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoicePayments = [{ PaymentID: 'PAY-77', Amount: 40 }]
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { success: boolean }).success, true)
  assert.ok(!paymentStillThere())
  assert.equal(row('log-7').externalTransactionId, 'PAY-42')
})

test('the named payment still listed ON the invoice is reported as one the ledger holds', async () => {
  // Two answers from the same ledger: the payment GET says DELETED, the invoice still lists it. The
  // contradiction is resolved in favour of "still there", because that is the reading that refuses.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoicePayments = [{ PaymentID: 'pay-42', Amount: 100 }]
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_still_holds_payment')
  assert.match((result as { error: string }).error, /PAY-42 \(status still listed on that invoice\)/)
  assert.ok(paymentStillThere())
})

test('an invoice the accounting system cannot be asked about refuses, and deletes nothing', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoiceError = 'connection reset'
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /about payment INV-abc[\s\S]*connection reset/)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('an invoice that lists no payments AT ALL is a question unanswered, not an answer of "none"', async () => {
  // An unpaid invoice answers with an EMPTY list. A response carrying no list is a different thing,
  // and reading it as "nothing is standing there" would delete the receipt on the absence of a field.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoicePayments = null
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /did not list the payments standing on that invoice/)
  assert.ok(paymentStillThere())
})

test('an invoice the accounting system returns nothing for refuses too', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoiceMissing = true
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.ok(paymentStillThere())
})

test('a standing payment with no readable amount cannot be ruled out, so it refuses', async () => {
  // The one that must not be skipped: a payment whose amount cannot be read is a payment that might
  // be for this receipt's amount, and `continue` here would be the same defect as a silently dropped
  // row in the refund walk.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroInvoicePayments = [{ PaymentID: 'PAY-77', Amount: null }]
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /\(PAY-77\) carries no readable amount/)
  assert.ok(paymentStillThere())
})

test('a document id IMS recorded itself is never disambiguated against the invoice', async () => {
  // The extra request is the price of accepting an id a HUMAN typed. A row whose id the processor
  // read back off Xero's own response names one payment and only one, so there is nothing to tell
  // apart and no reason to pay for a second call.
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments.set('PAY-9', 'DELETED')
  state.xeroInvoicePayments = [{ PaymentID: 'PAY-77', Amount: 100 }]
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { success: boolean }).success, true)
  assert.deepEqual(state.xeroCalls, ['Payments/PAY-9'], 'one call, about the id IMS wrote down itself')
})

test('a named payment Xero still reports as AUTHORISED is refused by that name', async () => {
  // "I have reversed it" is exactly the claim this path must not accept on its own. The check is the
  // same one the checkable rows face; only the way the id was obtained differs.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'AUTHORISED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_still_holds_payment')
  assert.match((result as { error: string }).error, /PAY-42 \(status AUTHORISED\)/)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('a reference Xero cannot find is a lookup failure, not a licence to delete', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-TYPO')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.ok(paymentStillThere())
})

test('an OK response carrying no payment is not an answer either', async () => {
  // Neither an error nor a payment. Read as "nothing there", it would delete the receipt on the
  // absence of evidence — the same move as reading a FAILED row as "nothing posted".
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { omit: true })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.ok(paymentStillThere())
})

test('a payment Xero reports with no amount cannot be matched to this receipt, so it refuses', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.xeroPaymentDetails.set('PAY-42', { amount: null })
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'ledger_lookup_failed')
  assert.match((result as { error: string }).error, /no amount/)
  assert.ok(paymentStillThere())
})

test('with no ledger invoice recorded there is nothing to attribute the payment to', async () => {
  // "It is deleted" says nothing about THIS receipt unless it was on THIS document, and an invoice
  // that never posted cannot have carried it. Refused before Xero is troubled at all.
  const { reverseLedgerPayment } = await loadActions()
  state.order.accountingInvoiceId = null
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'asserted_payment_unattributable')
  assert.equal(state.xeroCalls.length, 0)
  assert.ok(paymentStillThere())
})

test('TWO undecided attempts cannot be settled by one reference', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [
    syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null }),
    syncRow({ id: 'log-8', status: 'FAILED', externalTransactionId: null }),
  ]
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'attempt_undecided_ambiguous')
  assert.equal(state.xeroCalls.length, 0)
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
  assert.equal(row('log-8').status, 'FAILED')
})

test('an empty reference is the same as none, so it lands on the refusal rather than on a lookup', async () => {
  // A blank box must not become a GET for the empty string, which addresses Xero's WHOLE payment
  // collection rather than one payment.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  const result = await reverseLedgerPayment('pay-1', 'order-1', '   ')
  assert.equal((result as { code?: string }).code, 'attempt_undecided')
  assert.equal(state.xeroCalls.length, 0)
  assert.ok(paymentStillThere())
})

test('a reference cannot stand in for a row that HAS a document id of its own', async () => {
  // The checkable path must not become bypassable by naming a friendlier payment: a row that names
  // PAY-9 is checked as PAY-9, whatever the operator types.
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments.set('PAY-42', 'DELETED')
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.deepEqual(state.xeroCalls, ['Payments/PAY-9'])
  assert.equal((result as { code?: string }).code, 'ledger_still_holds_payment')
  assert.match((result as { error: string }).error, /PAY-9 \(status AUTHORISED\)/)
  assert.ok(paymentStillThere())
})

test('a retry that posts a document id while Xero is being asked aborts the asserted write', async () => {
  // The row was undecided when the reference was checked and carries a real payment id by the time
  // the write lands — a payment nobody has looked at. The compare-and-swap is on the ABSENCE of that
  // id as well as on the status, so the whole thing rolls back.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.mutateUnderLock = () => { row('log-7').externalTransactionId = 'PAY-99' }
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  // The mutation itself was made inside the transaction, so the rollback takes it with it — what
  // matters is that NOTHING this call intended to write survives: no CANCELLED, no asserted note.
  assert.equal(row('log-7').status, 'FAILED', 'nothing was retired')
  assert.equal(row('log-7').errorMessage, null, 'and no asserted-reversal note was left behind')
})

test('a SECOND undecided attempt appearing during the check still aborts the asserted reversal', async () => {
  // "Accounted for" is not "none": the asserted row is expected to be there, and a row this call
  // never checked with the ledger is not.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  state.mutateUnderLock = () => {
    state.syncRows.push(syncRow({ id: 'log-late', status: 'FAILED', externalTransactionId: null }))
  }
  const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  assert.equal(row('log-7').status, 'FAILED')
})

test('the audit says the reference came from a HUMAN, and which invoice it was checked against', async () => {
  // A reference IMS read off its own registration and one an operator typed are different kinds of
  // evidence. An audit trail that cannot tell them apart cannot answer "who said this was the right
  // payment" a year later.
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
  state.xeroPayments.set('PAY-42', 'DELETED')
  await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  const entry = state.activity.find((a) => a.action === 'payment_ledger_reversal_confirmed')
  assert.ok(entry)
  const metadata = entry.metadata as Record<string, unknown>
  assert.equal(metadata.assertedPaymentReference, 'PAY-42')
  assert.deepEqual(metadata.assertedUndecidedLogIds, ['log-7'])
  assert.equal(metadata.ledgerInvoiceId, 'INV-abc')
  assert.match(entry.description as string, /identified by the operator/)
})

test('a failed attempt appearing DURING the reversal aborts it rather than deleting over it', async () => {
  // The per-row compare-and-swap can only fence rows this call already knows about. The Xero GETs
  // take as long as Xero takes — long enough for the processor to claim a queued sibling, post it,
  // and record a failure with no document id. Deleting on top of that is the same defect reached
  // through a race instead of a misclassification.
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments = new Map([['PAY-9', 'DELETED']])
  state.mutateUnderLock = () => {
    state.syncRows.push(syncRow({ id: 'log-late', status: 'FAILED', externalTransactionId: null }))
  }
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere(), 'nothing may be deleted while an unaccountable attempt is present')
  assert.equal(row('log-1').status, 'SYNCED', 'and the verified row must roll back with it')
})

test('a connector this check cannot ask is refused rather than trusted', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [syncRow({ connector: 'retired-ledger' })]
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'connector_not_supported')
  assert.equal(state.xeroCalls.length, 0)
  assert.ok(paymentStillThere())
})

test('with nothing holding the receipt, the reversal sends the operator back to the ordinary delete', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = []
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'no_ledger_hold')
  assert.ok(paymentStillThere())
})

test('a registration that moved between the Xero check and the write is refused, not overwritten', async () => {
  // The row was re-posted under a NEW document id after Xero told us the old one was deleted. The
  // conclusion was drawn about PAY-9; it must not land on PAY-10.
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments.set('PAY-9', 'DELETED')
  state.mutateUnderLock = () => { state.syncRows[0].externalTransactionId = 'PAY-10' }
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  assert.equal(row().status, 'SYNCED', 'nothing was retired')
})

test('the confirmation is recorded with the document it checked and who checked it', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.xeroPayments.set('PAY-9', 'DELETED')
  await reverseLedgerPayment('pay-1', 'order-1')
  const entry = state.activity.find((a) => a.action === 'payment_ledger_reversal_confirmed')
  assert.ok(entry, 'undoing a payment that reached a real ledger must be on the record')
  assert.equal(entry.level, 'WARNING')
  const metadata = entry.metadata as Record<string, unknown>
  assert.deepEqual(metadata.externalTransactionIds, ['PAY-9'])
  assert.deepEqual(metadata.priorStatuses, ['SYNCED'])
  assert.deepEqual(metadata.accountingSyncLogIds, ['log-1'])
  assert.equal(metadata.userId, 'op-1')
  assert.equal(metadata.paymentId, 'pay-1')
})


// ---------------------------------------------------------------------------
// A refusal after a partial write must leave NOTHING behind
// ---------------------------------------------------------------------------

test('a delete refused mid-retirement leaves NO registration cancelled behind it', async () => {
  // Returning a refusal out of a Prisma interactive transaction COMMITS it. With two queued
  // registrations and one claimed under the lock, a returned refusal would commit the other one's
  // cancellation while telling the operator nothing was changed — a receipt still present with one
  // of its ledger registrations silently retired.
  const { deletePayment } = await loadActions()
  state.syncRows = [
    syncRow({ id: 'log-a', status: 'PENDING', externalTransactionId: null }),
    syncRow({ id: 'log-b', status: 'PENDING', externalTransactionId: null }),
  ]
  state.mutateAfterRegistrationRead = () => { state.syncRows[1].status = 'PROCESSING' }
  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.code, 'registration_in_flight')
  assert.ok(paymentStillThere())
  assert.equal(row('log-a').status, 'PENDING', 'the sibling registration must not be left CANCELLED')
})

test('a reversal refused between two registrations leaves NEITHER of them retired', async () => {
  const { reverseLedgerPayment } = await loadActions()
  state.syncRows = [
    syncRow({ id: 'log-a', status: 'SYNCED', externalTransactionId: 'PAY-9' }),
    syncRow({ id: 'log-b', status: 'SYNCED', externalTransactionId: 'PAY-8' }),
  ]
  state.xeroPayments = new Map([['PAY-9', 'DELETED'], ['PAY-8', 'DELETED']])
  // The second row is re-posted under a new id after Xero was asked; its compare-and-swap misses.
  state.mutateUnderLock = () => { state.syncRows[1].externalTransactionId = 'PAY-7' }
  const result = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((result as { code?: string }).code, 'hold_moved')
  assert.ok(paymentStillThere())
  assert.equal(row('log-a').status, 'SYNCED', 'the first row must roll back with the refusal')
  assert.equal(row('log-b').status, 'SYNCED')
})

// ---------------------------------------------------------------------------
// THE LAST MILE: the refusal has to be answerable from the screen it appears on
//
// Asserted against the source rather than a rendered tree, on the same grounds as the recovery
// panel's label test in tests/refund-park-recovery-action.test.ts: what is being pinned is whether
// a control EXISTS and what it is wired to, and a DOM harness for this panel would mostly test the
// harness. The behaviour behind it is covered by the action tests above.
// ---------------------------------------------------------------------------

test('the receipt panel offers the undecided attempt somewhere to go, and refuses to submit nothing', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const panel = readFileSync(join(process.cwd(), 'app/(dashboard)/sales/[id]/so-detail-client.tsx'), 'utf8')

  // The control exists, and it is NOT the ledger-hold one: that button promises IMS checked a
  // document id, and this row has none.
  assert.match(panel, /Check that payment and delete/)
  assert.match(panel, /Payment reference from the accounting system/)
  // Nothing may be submitted without a reference — an empty box would reach the action as "no
  // reference", which is the refusal the operator is standing in front of.
  assert.match(panel, /disabled=\{isPending \|\| assertedPaymentReference\.trim\(\)\.length === 0\}/)
  // And the reference is what the server is given.
  assert.match(panel, /reverseLedgerPayment\(p\.id, so\.id, reference\)/)
  // THE FIELD SURVIVES A CORRECTABLE MISTAKE. Rendered on which receipt is being resolved, not on
  // the refusal CODE — the code changes with every answer the ledger gives ("that payment is on
  // another invoice"), and a field that disappeared on the first typo would restore the dead end.
  assert.match(panel, /\{undecidedAttempt === p\.id && \(/)
  assert.match(panel, /setUndecidedAttempt\(result\.code === 'registration_attempt_undecided' \? p\.id : null\)/)
})

// ---------------------------------------------------------------------------
// o3d-psrx r18 (Codex HIGH 2) — THE REMOVAL PATH WEIGHS THE STORED DECIMALS TOO.
//
// `removePaymentAndSettlePaidAt` is the third caller of `coversDocumentTotal`, and it decides whether
// a document that just lost a receipt is still settled. It summed `Payment.amount` and read
// `SalesOrder.totalForeign` through `Number(...)`, and neither column fits in a double at four
// decimals across its range: at 549755813888 (2^39) the neighbouring doubles are about 0.00012 apart.
// So an order left one whole minor unit short of its total read as still fully paid, `paidAt` stayed
// set, and the UI went on showing a document as settled by receipts that fall short of it.
//
// ROUTE: the real `deletePayment`, through the real transaction, asserting on the write it issues.
// MUTATION: put `Number(...)` back around either operand in `removePaymentAndSettlePaidAt` and the
// headline fails — the remaining receipt collapses onto the order total and `paidAt` survives.
// ---------------------------------------------------------------------------

/** Two valid four-decimal amounts one whole minor unit apart, indistinguishable as doubles. */
const R18_SHORT = '549755813888.0002'
const R18_TOTAL = '549755813888.0003'

test('[o3d-psrx r18] a removal leaving the order ONE MINOR UNIT short clears paidAt', async () => {
  const { deletePayment } = await loadActions()
  assert.equal(Number(R18_SHORT), Number(R18_TOTAL),
    'PRECONDITION: the two stored values collapse onto one double — the finding itself')

  state.order = { ...state.order, currency: 'CLF', totalForeign: R18_TOTAL }
  state.payments = [
    { id: 'pay-1', orderId: 'order-1', refundId: null, amount: '0.0001', currency: 'CLF' },
    { id: 'pay-2', orderId: 'order-1', refundId: null, amount: R18_SHORT, currency: 'CLF' },
  ]
  // CANCELLED with no document id is the one status that lets a receipt go — see the case above — so
  // the delete reaches the settlement write instead of being refused by the ledger hold.
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null })]

  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.ok(!paymentStillThere(), 'PRECONDITION: the receipt really was removed')
  assert.equal(state.order.paidAt, null,
    'THE FINDING: what is left is one whole minor unit short of the order, so the document is no '
    + 'longer settled by its receipts and paidAt must go with them')
})

test('[o3d-psrx r18] CONTROL: a removal the remaining receipts still cover leaves paidAt alone', async () => {
  const { deletePayment } = await loadActions()
  state.order = { ...state.order, currency: 'CLF', totalForeign: R18_TOTAL }
  state.payments = [
    { id: 'pay-1', orderId: 'order-1', refundId: null, amount: '0.0001', currency: 'CLF' },
    { id: 'pay-2', orderId: 'order-1', refundId: null, amount: R18_TOTAL, currency: 'CLF' },
  ]
  state.syncRows = [syncRow({ status: 'CANCELLED', externalTransactionId: null })]

  const result = await deletePayment('pay-1', 'order-1')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.ok(!paymentStillThere())
  assert.notEqual(state.order.paidAt, null,
    'an over-payment being removed does not unsettle a document the rest of the receipts still cover '
    + '— a rule that cleared here would re-arm Mark Paid over money that has already moved')
})

// ---------------------------------------------------------------------------
// o3d-h9pb: every Xero by-id read here is bound to the document that was ASKED FOR, and an unreadable
// answer is UNKNOWN — refused as a failed lookup — never "reversed", never "absent", never a match.
//
// Three sites, three isolating arms. Each arm varies ONE response and leaves the other two ordinary, so
// a site that stops checking is caught by its own arm and by no other's.
// ---------------------------------------------------------------------------

function shapesFor(key: 'Payments' | 'Invoices', idField: string, id: string, good: Record<string, unknown>) {
  return [
    { name: 'wrong id', body: { [key]: [{ ...good, [idField]: `OTHER-${id}` }] }, reason: /answered the request for .* with OTHER-/ },
    { name: 'empty array', body: { [key]: [] }, reason: /no \w+ document for that id/ },
    { name: 'multiple documents', body: { [key]: [good, { ...good, [idField]: `OTHER-${id}` }] }, reason: /with 2 \w+ documents/ },
    { name: 'missing key', body: {}, reason: /no \w+ collection/ },
    { name: 'malformed body', body: 'not-an-object', reason: /not an object/ },
    { name: 'null', body: null, reason: /not an object/ },
  ]
}

test('[o3d-h9pb site 1: reverseLedgerPayment ledger-hold read] a payment other than the one asked for is not an answer', async () => {
  const { reverseLedgerPayment } = await loadActions()
  // CONTROL: the correct document, reversed, lets the delete through — so the refusals below are about
  // the SHAPE and not about an unrelated reason the path would refuse anyway.
  state.xeroPayments.set('PAY-9', 'DELETED')
  const control = await reverseLedgerPayment('pay-1', 'order-1')
  assert.equal((control as { success: boolean }).success, true, JSON.stringify(control))
  assert.ok(!paymentStillThere(), 'PRECONDITION: the control really deleted the receipt')

  let cases = 0
  const good = { PaymentID: 'PAY-9', Status: 'DELETED' }
  for (const shape of shapesFor('Payments', 'PaymentID', 'PAY-9', good)) {
    state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: 'GBP' }]
    state.syncRows = [syncRow()]
    state.xeroCalls = []
    state.xeroRawServed = 0
    state.xeroRaw = { payment: { body: shape.body } }
    const result = await reverseLedgerPayment('pay-1', 'order-1') as { success: boolean; code?: string; error?: string }
    assert.equal(state.xeroRawServed, 1, `PRECONDITION (${shape.name}): the raw shape reached the production read`)
    assert.equal(result.success, false, `${shape.name}: ${JSON.stringify(result)}`)
    assert.equal(result.code, 'ledger_lookup_failed', `${shape.name}: UNKNOWN, not "reversed"`)
    assert.match(result.error ?? '', shape.reason, `${shape.name}: names what came back`)
    assert.ok(paymentStillThere(), `${shape.name}: the receipt must survive`)
    cases += 1
  }
  assert.equal(cases, 6)
  console.log(`# o3d-h9pb site 1 (sales.ts ledger-hold payment read): ${cases} unreadable cases + 1 correct-document control`)
})

test('[o3d-h9pb site 2: operator-named payment read] a different payment of the same value does not stand in for it', async () => {
  const { reverseLedgerPayment } = await loadActions()
  const arrange = () => {
    state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: 'GBP' }]
    state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
    state.xeroPayments.set('PAY-42', 'DELETED')
    state.xeroCalls = []
    state.xeroRawServed = 0
  }
  arrange()
  const control = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((control as { success: boolean }).success, true, JSON.stringify(control))
  assert.ok(!paymentStillThere(), 'PRECONDITION: the control really deleted the receipt')

  let cases = 0
  // Everything else about the payment is RIGHT (on this order's invoice, this amount, DELETED), so the
  // only thing that can refuse the wrong-id arm is the binding to the reference that was typed.
  const good = { PaymentID: 'PAY-42', Status: 'DELETED', Amount: 100, Invoice: { InvoiceID: 'INV-abc', CurrencyCode: 'GBP' } }
  for (const shape of shapesFor('Payments', 'PaymentID', 'PAY-42', good)) {
    arrange()
    state.xeroRaw = { payment: { body: shape.body } }
    const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
    assert.equal(state.xeroRawServed, 1, `PRECONDITION (${shape.name}): the raw shape reached the production read`)
    assert.equal((result as { code?: string }).code, 'ledger_lookup_failed', `${shape.name}: ${JSON.stringify(result)}`)
    assert.match((result as { error: string }).error, /did not return exactly the payment with that reference/, `${shape.name}: refused at THIS site`)
    assert.match((result as { error: string }).error, shape.reason, `${shape.name}: names what came back`)
    assert.ok(paymentStillThere(), `${shape.name}: the receipt must survive`)
    assert.deepEqual(state.xeroCalls, ['Payments/PAY-42'], `${shape.name}: refused before the invoice was asked`)
    cases += 1
  }
  assert.equal(cases, 6)
  console.log(`# o3d-h9pb site 2 (sales.ts operator-named payment read): ${cases} unreadable cases + 1 correct-document control`)
})

test('[o3d-h9pb site 3: invoice standing-payments read] a different invoice cannot answer "nothing is standing here"', async () => {
  const { reverseLedgerPayment } = await loadActions()
  const arrange = () => {
    state.payments = [{ id: 'pay-1', orderId: 'order-1', refundId: null, amount: 100, currency: 'GBP' }]
    state.syncRows = [syncRow({ id: 'log-7', status: 'FAILED', externalTransactionId: null })]
    state.xeroPayments.set('PAY-42', 'DELETED')
    state.xeroCalls = []
    state.xeroRawServed = 0
  }
  arrange()
  const control = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
  assert.equal((control as { success: boolean }).success, true, JSON.stringify(control))
  assert.ok(!paymentStillThere(), 'PRECONDITION: the control really deleted the receipt')

  let cases = 0
  // The invoice a wrong-id body carries would pass every later check (currency GBP, nothing standing),
  // so only the binding to the requested invoice id can refuse it.
  const good = { InvoiceID: 'INV-abc', CurrencyCode: 'GBP', Payments: [] }
  for (const shape of shapesFor('Invoices', 'InvoiceID', 'INV-abc', good)) {
    arrange()
    state.xeroRaw = { invoice: { body: shape.body } }
    const result = await reverseLedgerPayment('pay-1', 'order-1', 'PAY-42')
    assert.equal(state.xeroRawServed, 1, `PRECONDITION (${shape.name}): the raw shape reached the production read`)
    assert.equal((result as { code?: string }).code, 'ledger_lookup_failed', `${shape.name}: ${JSON.stringify(result)}`)
    assert.match((result as { error: string }).error, /did not list the payments standing on that invoice/, `${shape.name}: refused at THIS site`)
    assert.ok(paymentStillThere(), `${shape.name}: the receipt must survive`)
    cases += 1
  }
  assert.equal(cases, 6)
  console.log(`# o3d-h9pb site 3 (sales.ts invoice standing-payments read): ${cases} unreadable cases + 1 correct-document control`)
})
