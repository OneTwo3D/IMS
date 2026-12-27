import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import { fakeFxClient } from './helpers/fx-fake-client'

/**
 * o3d-psrx r5 (Codex HIGH 1, second half) — A RECEIPT REPLACES THE OFF-LEDGER PROVENANCE, INCLUDING
 * ON AN ORDER THAT WAS ALREADY PAID.
 *
 * `SalesOrder.unregisteredPaidAt` means "this paid flag was entered with no ledger receipt behind it
 * and none coming". r2 wrote, in `addPayment`, that "an order marked paid by hand and THEN given a
 * receipt must lose the marker" — and put the clearing write inside `if (becamePaid)`, which requires
 * `!so.paidAt`. The one order that sentence is about takes the other branch: it is ALREADY paid, so
 * the receipt lands, an INVOICE_PAYMENT is registered for it moments later, and the marker stands.
 *
 * WHAT IT COSTS. That marker is the paid-episode fence's lower bound and it is what makes
 * `PAID_WITHOUT_LEDGER_RECEIPT` reachable. A sale with a real, posted, ledger-visible receipt
 * therefore kept answering "IMS was never going to tell the ledger about a payment here", and a
 * genuine chargeback against it was never recognised — indefinitely, because nothing else clears the
 * column.
 *
 * WHY THIS DRIVES THE ACTION RATHER THAN RE-STATING ITS SHAPE. The defect was entirely in the WIRING:
 * the rule was written down correctly, in a branch that the case it was written for cannot reach. A
 * test that rebuilt `addPayment`'s writes by hand would have sailed straight over it, exactly as the
 * r2 concurrency test did. So the real action runs, with the database recorded rather than mocked
 * away per-call, and the assertions are on the writes it actually issues.
 *
 * r6 (Codex HIGH 2) — AND THE REPLACEMENT IS BY COVERAGE, NOT BY EXISTENCE.
 *
 * r5 cleared the marker on ANY non-refund receipt. `addPayment` explicitly permits PARTIAL receipts —
 * its only amount guard rejects an over-payment — so a GBP 1 receipt on a GBP 100 order marked paid by
 * hand erased the evidence that the other GBP 99 was settled off-ledger, which is a statement about the
 * whole balance and was still true. The rule is now the one `becamePaid` already applied: the
 * non-refund receipts on the order, this one included, must COVER its total. The two arms below —
 * partial leaves it standing, cumulative cover clears it — are the halves of that sentence, and
 * tests/accounting/partial-receipt-paid-provenance.test.ts is what the surviving marker then buys.
 */

type Row = Record<string, unknown>

const state = {
  order: null as Row | null,
  payments: [] as Row[],
  created: [] as Row[],
  updates: [] as { where: Row; data: Row }[],
  updateManys: [] as { where: Row; data: Row }[],
  registered: [] as Row[],
}

function reset(order: Row) {
  state.order = order
  state.payments = []
  state.created = []
  state.updates = []
  state.updateManys = []
  state.registered = []
}

const tx = {
  returnCase: { findMany: async () => [] },
  accountingDocumentDeletion: { findFirst: async () => null }, // o3d-ngmt.21: no delete is pending
  $queryRaw: async () => [],
  $executeRaw: async () => 0,
  salesOrderPaidEvent: { create: async () => ({}) },
  salesOrder: {
    findUnique: async () => state.order,
    update: async (args: { where: Row; data: Row }) => {
      state.updates.push(args)
      return { id: 'so-1' }
    },
    updateMany: async (args: { where: Row; data: Row }) => {
      state.updateManys.push(args)
      return { count: 1 }
    },
  },
  payment: {
    findMany: async () => state.payments,
    create: async (args: { data: Row }) => {
      state.created.push(args.data)
      return { id: 'pay-1', paidAt: args.data.paidAt }
    },
  },
  salesOrderRefund: { findFirst: async (): Promise<{ totalForeign: number } | null> => null },
  // o3d-q0x56.4: a foreign receipt REFUSES without a rate, so the CLF orders below are given one.
  fxRate: fakeFxClient([{ fromCurrency: 'GBP', toCurrency: 'CLF', rate: '0.03', fetchedAt: new Date('2026-01-01T00:00:00.000Z') }]).fxRate,
  setting: fakeFxClient([]).setting,
  activityLog: { create: async () => ({}) },
}

mock.module('next/cache', {
  namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requirePermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requireFreshPermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requireInternalUser: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => {},
    redactActivityLogText: (value: string) => value,
  },
})
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/domain/accounting/invoice-payment-enqueue', {
  namedExports: {
    registerInvoicePaymentWithLedger: async (args: Row) => { state.registered.push(args) },
    loadInvoicePaymentSyncRows: async () => [],
    payloadPaymentId: () => null,
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      ...tx,
      $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      setting: { findUnique: async () => null },
    },
  },
})

async function addPayment(input: Row) {
  const mod = await import('../app/actions/sales.ts')
  return mod.addPayment(input as never)
}

/** The order this finding is about: paid by hand, no receipt, provenance recorded. */
const HAND_MARKED_PAID = {
  id: 'so-1',
  orderNumber: 'SO-1',
  externalOrderNumber: null,
  status: 'SHIPPED',
  refundStatus: null,
  currency: 'GBP',
  totalForeign: 100,
  totalBase: 100,
  fxRateToBase: 1,
  paidAt: new Date('2026-08-20T09:00:00.000Z'),
  invoiceNumber: 'INV-1',
}

test('[o3d-psrx r5] a COVERING receipt on an ALREADY-paid order clears its off-ledger provenance', async () => {
  reset({ ...HAND_MARKED_PAID })

  const result = await addPayment({ orderId: 'so-1', amount: 100, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))

  // THE PRECONDITION. This case only exists on the branch `becamePaid` cannot reach, so the test is
  // worthless unless the action really did take that branch: the receipt was written, and the
  // becamePaid `update` (which writes paidAt) was NOT issued.
  assert.equal(state.created.length, 1, 'the receipt must actually have been recorded')
  assert.equal(state.updates.length, 0,
    'the order was already paid, so the becamePaid path must NOT have run — that is the whole finding')

  const cleared = state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data)
  assert.equal(cleared.length, 1, 'the receipt must replace the off-ledger provenance')
  assert.deepEqual(cleared[0].data, { unregisteredPaidAt: null },
    'and it must clear ONLY the provenance — re-stamping paidAt would move a settlement date')
  assert.deepEqual(cleared[0].where, { id: 'so-1', unregisteredPaidAt: { not: null } })

  // And the receipt really is registered with the ledger, which is what makes the stale marker a lie.
  assert.equal(state.registered.length, 1)
})

test('[o3d-psrx r5] CONTROL: a receipt that MAKES the order paid still clears it in the paid write', async () => {
  reset({ ...HAND_MARKED_PAID, paidAt: null })

  const result = await addPayment({ orderId: 'so-1', amount: 100, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))

  assert.equal(state.updates.length, 1, 'the becamePaid path must have run')
  assert.deepEqual(state.updates[0].data.unregisteredPaidAt, null)
  assert.equal(state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data).length, 0,
    'and it must not ALSO issue the second write — one paid transition, one provenance write')
})

test('[o3d-psrx r5] CONTROL: a REFUND receipt does not touch the invoice-side provenance', async () => {
  reset({ ...HAND_MARKED_PAID })
  // A refund receipt settles a credit note, not the invoice, so it says nothing about whether the
  // ledger was ever told about the invoice payment.
  const withRefund = { ...tx.salesOrderRefund }
  tx.salesOrderRefund.findFirst = async () => ({ totalForeign: 100 })

  const result = await addPayment({ orderId: 'so-1', refundId: 'ref-1', amount: 100, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(state.created.length, 1, 'the refund receipt must actually have been recorded')
  assert.equal(state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data).length, 0)
  assert.equal(state.registered.length, 0, 'and no INVOICE_PAYMENT is raised for a refund receipt')

  tx.salesOrderRefund.findFirst = withRefund.findFirst
})

test('[o3d-psrx r6] a PARTIAL receipt on an already-paid order leaves the provenance STANDING', async () => {
  reset({ ...HAND_MARKED_PAID })

  // A penny of a hundred pounds. The action accepts it — its only amount guard is against an
  // OVER-payment — and that acceptance is the whole finding: r5 treated the receipt's EXISTENCE as
  // the replacement, so this write erased the evidence that the other GBP 99 was settled off-ledger.
  const result = await addPayment({ orderId: 'so-1', amount: 1, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))

  // THE PRECONDITIONS, so this cannot pass by refusing the receipt or by taking the paid branch.
  assert.equal(state.created.length, 1, 'the partial receipt must actually have been recorded')
  assert.equal(Number(state.created[0].amount), 1)
  assert.equal(state.updates.length, 0, 'the order was already paid — the becamePaid path must not run')

  assert.deepEqual(state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data), [],
    'GBP 1 does not settle GBP 100, so the marker — which speaks for the WHOLE paid balance — stands')

  // And the receipt is still registered with the ledger. Withholding the provenance change is not
  // withholding the registration; the two are different facts.
  assert.equal(state.registered.length, 1)
})

test('[o3d-psrx r6] the receipt that COMPLETES the cover clears it — cumulatively, not on its own size', async () => {
  reset({ ...HAND_MARKED_PAID })
  // GBP 99 already recorded against this order. The receipt below is GBP 1 — identical in size to the
  // one above, and this time it is the one that finishes the job.
  state.payments = [{ amount: 99, currency: 'GBP' }]

  const result = await addPayment({ orderId: 'so-1', amount: 1, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))

  assert.equal(state.created.length, 1, 'the receipt must actually have been recorded')
  assert.equal(state.updates.length, 0, 'still the already-paid branch — paidAt must not be re-stamped')

  const cleared = state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data)
  assert.equal(cleared.length, 1, 'the receipts now cover the total, so nothing is settled off-ledger')
  assert.deepEqual(cleared[0].data, { unregisteredPaidAt: null })
  assert.deepEqual(cleared[0].where, { id: 'so-1', unregisteredPaidAt: { not: null } })
})

test('[o3d-psrx r6] CONTROL: a partial receipt that MAKES the order paid is not a thing', async () => {
  reset({ ...HAND_MARKED_PAID, paidAt: null })

  const result = await addPayment({ orderId: 'so-1', amount: 1, currency: 'GBP' })
  assert.equal(result.success, true, JSON.stringify(result))

  // The unpaid arm was always coverage-tested; this states that r6 did not loosen it. GBP 1 neither
  // sets `paidAt` nor touches the provenance of a flag that is not set.
  assert.equal(state.created.length, 1)
  assert.equal(state.updates.length, 0, 'GBP 1 of GBP 100 is not a paid transition')
  assert.deepEqual(state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data), [])
})

// ---------------------------------------------------------------------------
// o3d-psrx r18 (Codex HIGH 2) — THE WRITER HALF OF THE COVERAGE RULE, ON STORED DECIMALS.
//
// `coversDocumentTotal` decides whether this action clears `SalesOrder.unregisteredPaidAt`, and every
// figure it weighs is a `Decimal(18, 4)` column: the order's `totalForeign` and each `Payment.amount`.
// Round 7 summed them with `Number(...)`. A double cannot hold four decimals across that column's
// range — at 549755813888 (2^39) the neighbouring doubles are about 0.00012 apart — so a receipt set a
// whole minor unit short of the order collapsed onto the order's own total and the marker was cleared
// over a balance that is still settled by nothing any ledger was told about. The reader then has one
// registration to look at, its removal is GONE, and a chargeback credit note is raised.
//
// WHY THIS DRIVES THE ACTION. Same reason r5 gave: the defect is in what the action HANDS the rule,
// not in the rule, and a test that rebuilt the comparison by hand would pass over it. The mocked
// database returns `Prisma.Decimal`s here because that is what Prisma returns.
//
// MUTATION: put `Number(...)` back around either operand of the coverage test in `addPayment` and the
// first test below fails — the two values become one and the marker is cleared.
// ---------------------------------------------------------------------------

/** A CLF order — a genuinely four-decimal currency — one minor unit above what its receipts settle. */
const FOUR_DP_ORDER = {
  ...HAND_MARKED_PAID,
  currency: 'CLF',
  totalForeign: toDecimal('549755813888.0003'),
  totalBase: toDecimal('549755813888.0003'),
}

test('[o3d-psrx r18] receipts ONE MINOR UNIT short of a four-decimal order leave the provenance STANDING', async () => {
  reset({ ...FOUR_DP_ORDER })
  // Already recorded: everything but the last minor unit, less the receipt about to be added.
  state.payments = [{ amount: toDecimal('549755813887.0002'), currency: 'CLF' }]

  const result = await addPayment({ orderId: 'so-1', amount: 1, currency: 'CLF' })
  assert.equal(result.success, true, JSON.stringify(result))

  // THE PRECONDITIONS, so this cannot pass by refusing the receipt or by taking the paid branch.
  assert.equal(state.created.length, 1, 'the receipt must actually have been recorded')
  assert.equal(state.updates.length, 0, 'the order was already paid — the becamePaid path must not run')
  // And the sum really is one minor unit short, and really is invisible to a double.
  assert.equal(toDecimal('549755813887.0002').add(1).toString(), '549755813888.0002')
  assert.equal(Number('549755813888.0002'), Number('549755813888.0003'),
    'PRECONDITION: the two figures collapse onto one double — which is the finding')

  assert.deepEqual(state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data), [],
    'THE FINDING: one whole minor unit short of the total is not coverage, so the marker — which '
    + 'speaks for the WHOLE paid balance — must stand')

  // And the receipt is still registered with the ledger: withholding the provenance change is not
  // withholding the registration.
  assert.equal(state.registered.length, 1)
})

test('[o3d-psrx r18] CONTROL: the receipt that completes a four-decimal cover still clears it', async () => {
  reset({ ...FOUR_DP_ORDER })
  // The same order, the same receipt size, one minor unit more already recorded.
  state.payments = [{ amount: toDecimal('549755813887.0003'), currency: 'CLF' }]

  const result = await addPayment({ orderId: 'so-1', amount: 1, currency: 'CLF' })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(state.created.length, 1, 'the receipt must actually have been recorded')

  const cleared = state.updateManys.filter((u) => 'unregisteredPaidAt' in u.data)
  assert.equal(cleared.length, 1,
    'exact coverage is coverage — a rule that refused here would leave every large order marked '
    + 'off-ledger for ever, which withholds genuine chargeback detection instead of narrowing it')
  assert.deepEqual(cleared[0].data, { unregisteredPaidAt: null })
})

test('[o3d-psrx r18] and the over-payment guard is exact too, and its band is derived', async () => {
  // The other rule in this block that computed in `Number` on stored decimals. Its band was a literal
  // `0.0001` — EXACTLY one whole minor unit in the two four-decimal currencies the repository
  // supports — so an over-payment of a full minor unit was admitted by a tolerance that only ever
  // existed to absorb arithmetic dust. It is now `ledgerAmountEpsilon(null)`, half the finest unit.
  //
  // MUTATION: restore the `0.0001` literal, or the `Number(...)` summation, and this test fails.
  reset({ ...FOUR_DP_ORDER })
  state.payments = [{ amount: toDecimal('549755813888.0003'), currency: 'CLF' }]

  const overPaid = await addPayment({ orderId: 'so-1', amount: 0.0001, currency: 'CLF' })
  assert.equal(overPaid.success, false, 'a whole minor unit beyond the total is an over-payment')
  assert.match(String(overPaid.error), /exceeds remaining balance/)
  assert.equal(state.created.length, 0, 'and nothing is written')

  // CONTROL: the exact remaining balance is still accepted, so the guard has been tightened rather
  // than turned into a refusal of the last receipt on every order.
  reset({ ...FOUR_DP_ORDER })
  state.payments = [{ amount: toDecimal('549755813888.0002'), currency: 'CLF' }]
  const exact = await addPayment({ orderId: 'so-1', amount: 0.0001, currency: 'CLF' })
  assert.equal(exact.success, true, JSON.stringify(exact))
  assert.equal(state.created.length, 1)
})
