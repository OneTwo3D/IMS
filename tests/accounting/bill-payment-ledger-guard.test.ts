import assert from 'node:assert/strict'
import test from 'node:test'
import { toDecimal } from '@/lib/domain/math/decimal'
import { judgeBillPaymentAgainstLedger, type BillLedgerReading } from '@/lib/domain/accounting/bill-payment-ledger-guard'
import { readBillLedgerStanding } from '@/lib/connectors/xero/bill-ledger-reading'
import { claimHeldFrom } from '@/lib/domain/accounting/sync-claim-fence'
import { billPaymentLedgerRefusal, type BillPaymentGuardDeps } from '@/lib/connectors/xero/sync-processor'

/**
 * A queued bill payment must never be posted onto a bill the ledger already shows as settled (an operator recorded the payment by hand and then marked
 * the bill paid): refused before the transport call, the row not marked posted; an unreadable bill is not sent and is retryable.
 */

const BILL = 'bill-1'
const ok = (amountDue: string | null): BillLedgerReading => ({ ok: true, billNumber: 'BILL-77', amountDue: amountDue === null ? null : toDecimal(amountDue), currency: 'GBP', status: 'AUTHORISED' })

test('judge: due covers the payment -> post; exactly the due amount -> post', () => {
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 40, reading: ok('100.00') }).outcome, 'post')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100, reading: ok('100.00') }).outcome, 'post')
})

test('judge: already fully paid -> refuse, naming the bill and both amounts', () => {
  const verdict = judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100, reading: ok('0.00') })
  assert.equal(verdict.outcome, 'refuse')
  assert.ok(verdict.outcome === 'refuse' && verdict.kind === 'ALREADY_PAID')
  assert.match(verdict.message, /BILL-77/)
  assert.match(verdict.message, /100\.00 GBP/)
  assert.match(verdict.message, /already fully paid/)
  assert.doesNotMatch(verdict.message, /xero/i)
})

test('judge: due less than the payment -> overpayment refusal, with a one-minor-unit tolerance', () => {
  const verdict = judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100, reading: ok('60.00') })
  assert.ok(verdict.outcome === 'refuse' && verdict.kind === 'OVERPAYMENT')
  assert.match(verdict.message, /60\.00 GBP still due/)
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100.004, reading: ok('100.00') }).outcome, 'post')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100.01, reading: ok('100.00') }).outcome, 'refuse')
})

test('judge: unreadable bill or amount due -> unreadable (never post)', () => {
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 10, reading: { ok: false, reason: 'HTTP 500' } }).outcome, 'unreadable')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 10, reading: ok(null) }).outcome, 'unreadable')
})

test('reading: binds to the requested bill, reads AmountDue, and a wrong or absent document is unreadable', async () => {
  const body = (over: Record<string, unknown>) => ({ Invoices: [{ InvoiceID: BILL, InvoiceNumber: 'B1', CurrencyCode: 'GBP', AmountDue: 25.5, ...over }] })
  const good = await readBillLedgerStanding(BILL, async () => ({ ok: true, status: 200, data: body({}) as never }))
  assert.ok(good.ok && good.amountDue?.toFixed(2) === '25.50' && good.billNumber === 'B1')
  const other = await readBillLedgerStanding(BILL, async () => ({ ok: true, status: 200, data: body({ InvoiceID: 'bill-2' }) as never }))
  assert.equal(other.ok, false)
  const missing = await readBillLedgerStanding(BILL, async () => ({ ok: true, status: 200, data: body({ AmountDue: undefined }) as never }))
  assert.ok(missing.ok && missing.amountDue === null)
  const failed = await readBillLedgerStanding(BILL, async () => ({ ok: false, status: 503, error: 'down' }))
  assert.equal(failed.ok, false)
  const threw = await readBillLedgerStanding(BILL, async () => { throw new Error('socket') })
  assert.equal(threw.ok, false)
})

function harness(over: Partial<BillPaymentGuardDeps> & { due?: unknown; status?: number }) {
  const calls = { get: [] as string[], retire: [] as string[], log: [] as Array<Record<string, unknown>> }
  const deps: BillPaymentGuardDeps = {
    get: async (path) => {
      calls.get.push(path)
      return over.status && over.status !== 200
        ? { ok: false, status: over.status, error: 'boom' }
        : { ok: true, status: 200, data: { Invoices: [{ InvoiceID: BILL, InvoiceNumber: 'BILL-77', CurrencyCode: 'GBP', AmountDue: over.due }] } as never }
    },
    attemptedBefore: async () => false,
    retire: async (_id, _lease, reason) => { calls.retire.push(reason); return true },
    log: (async (entry: Record<string, unknown>) => { calls.log.push(entry) }) as never,
    ...over,
  }
  const run = (amount: number) => billPaymentLedgerRefusal({ entryId: 'e1', lease: claimHeldFrom(new Date()), referenceType: 'PurchaseInvoice', referenceId: 'inv1', accountingInvoiceId: BILL, amount }, deps)
  return { run, calls }
}

test('processor guard: already paid bill -> row retired with the reason, an ERROR logged, success+skipped (nothing sent, not posted)', async () => {
  const h = harness({ due: 0 })
  const result = await h.run(100)
  assert.deepEqual(result, { success: true, skipped: true })
  assert.equal(h.calls.retire.length, 1)
  assert.match(h.calls.retire[0], /already fully paid/)
  assert.equal(h.calls.log[0].action, 'bill_payment_refused_ledger_settled')
  assert.equal(h.calls.log[0].level, 'ERROR')
})

test('processor guard: partial due below the payment -> overpayment refusal', async () => {
  const h = harness({ due: 30 })
  const result = await h.run(100)
  assert.deepEqual(result, { success: true, skipped: true })
  assert.match(h.calls.retire[0], /overpay/)
})

test('processor guard: due covers the payment -> null (the post proceeds), nothing retired', async () => {
  const h = harness({ due: 100 })
  assert.equal(await h.run(100), null)
  assert.equal(h.calls.retire.length, 0)
  assert.equal(h.calls.get[0], `Invoices/${BILL}`)
})

test('processor guard: read error -> failure (retryable), not sent, nothing retired', async () => {
  const h = harness({ status: 503 })
  const result = await h.run(100)
  assert.ok(result && result.success === false && /could not read bill/.test(result.error ?? ''))
  assert.equal(h.calls.retire.length, 0)
})

test('processor guard: unreadable AmountDue -> failure (retryable)', async () => {
  const h = harness({ due: 'n/a' })
  const result = await h.run(100)
  assert.ok(result && result.success === false)
  assert.equal(h.calls.retire.length, 0)
})

test('processor guard: a row an earlier attempt may have reached is left to the money-post fence (no read, no retirement)', async () => {
  const h = harness({ due: 0, attemptedBefore: async () => true })
  assert.equal(await h.run(100), null)
  assert.equal(h.calls.get.length, 0)
  assert.equal(h.calls.retire.length, 0)
})

test('judge: a VOIDED / DELETED bill is its own refusal, not "already fully paid"', () => {
  for (const status of ['VOIDED', 'DELETED']) {
    const verdict = judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100, reading: { ...(ok('0.00') as Extract<BillLedgerReading, { ok: true }>), status } })
    assert.ok(verdict.outcome === 'refuse' && verdict.kind === 'NOT_PAYABLE', status)
    assert.match(verdict.message, new RegExp(status))
    assert.doesNotMatch(verdict.message, /already fully paid/)
  }
})

test('judge: a DRAFT / SUBMITTED bill is NOT refused: not sent, retried, with the approve-it wording', () => {
  for (const status of ['DRAFT', 'SUBMITTED']) {
    const verdict = judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 100, reading: { ...(ok('100.00') as Extract<BillLedgerReading, { ok: true }>), status } })
    assert.equal(verdict.outcome, 'unreadable', status)
    assert.ok(verdict.outcome === 'unreadable' && /Approve the bill in the accounting system; IMS retries/.test(verdict.message))
  }
})

test('judge: a currency mismatch between bill and payment is unreadable, never judged; a match or an unstated payment currency is judged', () => {
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 10, currency: 'EUR', reading: ok('100.00') }).outcome, 'unreadable')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 10, currency: 'gbp', reading: ok('100.00') }).outcome, 'post')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 10, reading: ok('100.00') }).outcome, 'post')
})

test('judge: the overpayment tolerance is half a minor unit of the bill currency (JPY whole units, KWD three decimals)', () => {
  const read = (due: string, currency: string): BillLedgerReading => ({ ok: true, billNumber: null, amountDue: toDecimal(due), currency, status: 'AUTHORISED' })
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 1000, currency: 'JPY', reading: read('1000', 'JPY') }).outcome, 'post')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 1001, currency: 'JPY', reading: read('1000', 'JPY') }).outcome, 'refuse')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 5.001, currency: 'KWD', reading: read('5.000', 'KWD') }).outcome, 'refuse')
  assert.equal(judgeBillPaymentAgainstLedger({ accountingInvoiceId: BILL, amount: 5.0004, currency: 'KWD', reading: read('5.000', 'KWD') }).outcome, 'post')
})

test('processor guard: a refusal raises the exception-inbox item (bill, payment, amount due) only when this attempt retired the row', async () => {
  const raised: Array<Record<string, string>> = []
  const h = harness({ due: 0, recordRefusal: async (d) => { raised.push(d) } })
  await h.run(100)
  assert.equal(raised.length, 1)
  assert.equal(raised[0].accountingInvoiceId, BILL)
  assert.equal(raised[0].amount, '100')
  assert.equal(raised[0].amountDue, '0')
  const lost = harness({ due: 0, retire: async () => false, recordRefusal: async (d) => { raised.push(d) } })
  await lost.run(100)
  assert.equal(raised.length, 1, 'a lost claim raises nothing')
})
