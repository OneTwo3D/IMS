import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { ACME_LEDGER, registerAcmeLedger } from '../helpers/fictitious-accounting-connector.ts'

registerAcmeLedger()

/**
 * THE SHARED REVERSAL DECISION, ASKED BY A LEDGER THAT CANNOT LIST A DOCUMENT'S PAYMENTS.
 *
 * `readPaidProvenanceVerdicts` is the gate every payment poller reads its evidence through, and it takes two things from the
 * connector: whose registrations to read, and the payment ids the ledger lists on a document, or NULL when its read does not
 * enumerate them. Xero enumerates. NULL is "absence cannot be established", never "no payments", and only the fictitious
 * second connector (tests/helpers/fictitious-accounting-connector.ts) exercises that column of the table. It also shows that
 * one connector's registrations do not speak for another's documents.
 *
 * EVERY CASE IS READ THROUGH THE PRODUCTION READER over one set of rows, once per ledger, so nothing here hand-builds what the
 * reader derives (receipt names, amounts, the order total, the binding to the paid episode).
 */

const READ_AT_INSTANT = new Date('2026-08-20T12:00:00.000Z')
const BEFORE_READ = new Date('2026-08-20T11:00:00.000Z')
const AFTER_READ = new Date('2026-08-20T12:00:01.000Z')
/** When a channel or operator set the paid flag with nothing registered: before any registration below posted. */
const MARKED_AT = new Date('2026-08-20T10:00:00.000Z')

type Row = {
  id: string
  connector: string
  type: string
  referenceType: string
  referenceId: string
  status: string
  externalTransactionId: string | null
  syncedAt: Date | null
  syncedAtDatabaseClock: Date | null
  abandonedBeforeRemoteCall: boolean | null
  settlementBasis: string | null
  payload: unknown
}

const state = {
  rows: [] as Row[],
  receipts: [] as Array<{ id: string; orderId: string }>,
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      accountingSyncLog: {
        findMany: async ({ where }: { where: { connector: string; type: string; referenceType: string; referenceId: { in: string[] } } }) =>
          state.rows.filter((row) => row.connector === where.connector && row.type === where.type
            && row.referenceType === where.referenceType && where.referenceId.in.includes(row.referenceId)),
      },
      salesOrder: { findMany: async () => [{ id: 'so-1', totalForeign: '100.0000', currency: 'GBP' }] },
      payment: { findMany: async () => state.receipts },
    },
  },
})

const registration = (connector: string, overrides: Partial<Row> & { amount?: number } = {}): Row => {
  const { amount = 100, ...rest } = overrides
  const row = {
    id: `log_${connector}`,
    connector,
    type: 'INVOICE_PAYMENT',
    referenceType: 'SalesOrder',
    referenceId: 'so-1',
    status: 'SYNCED',
    externalTransactionId: 'PAY-1',
    syncedAt: BEFORE_READ as Date | null,
    abandonedBeforeRemoteCall: null,
    settlementBasis: null,
    payload: { amount, currency: 'GBP', accountingInvoiceId: 'inv_1' },
    ...rest,
  }
  return { syncedAtDatabaseClock: row.syncedAt, ...row }
}

async function read(connector: string, listed: ReadonlySet<string> | null, markedOffLedger: boolean, fence = true) {
  const [{ readPaidProvenanceVerdicts }, { databaseLedgerFence, zeroPaidIsProvenReversal }] = await Promise.all([
    import('@/lib/domain/accounting/payment-reversal'),
    import('@/lib/connectors/xero/invoice-delta'),
  ])
  const verdicts = await readPaidProvenanceVerdicts(
    [{ id: 'so-1', accountingInvoiceId: 'inv_1', unregisteredPaidAt: markedOffLedger ? MARKED_AT : null }] as never,
    {
      connector,
      registrationType: 'INVOICE_PAYMENT',
      referenceType: 'SalesOrder',
      ledgerObservedBefore: fence ? databaseLedgerFence(READ_AT_INSTANT) : null,
      ledgerListedPaymentIds: () => listed,
    },
  )
  const verdict = verdicts.get('so-1')!
  return { verdict: verdict.verdict, reverses: zeroPaidIsProvenReversal(verdict) }
}

type Case = {
  name: string
  registrations: Array<Partial<Row> & { amount?: number }>
  receipts: string[]
  markedOffLedger: boolean
  /** The payment ids an enumerating ledger (Xero) lists on the document. */
  listed: string[]
  xero: [verdict: string, reverses: boolean]
  unlisted: [verdict: string, reverses: boolean]
}

const CASES: Case[] = [
  {
    name: 'THE DEFECT: paid by an operator or a channel, nothing registered, no receipt',
    registrations: [], receipts: [], markedOffLedger: true, listed: [],
    xero: ['PAID_WITHOUT_LEDGER_RECEIPT', false], unlisted: ['PAID_WITHOUT_LEDGER_RECEIPT', false],
  },
  {
    name: 'THE CONTROL: the same absence of evidence, but the paid flag came from the ledger',
    registrations: [], receipts: [], markedOffLedger: false, listed: [],
    xero: ['NOTHING_REGISTERED', true], unlisted: ['NOTHING_REGISTERED', true],
  },
  {
    name: 'a local receipt IMS has not registered yet (the addPayment window)',
    registrations: [], receipts: ['pay_1'], markedOffLedger: true, listed: [],
    xero: ['RECEIPT_NOT_REGISTERED', false], unlisted: ['RECEIPT_NOT_REGISTERED', false],
  },
  {
    name: 'a registration this read cannot speak for (PENDING)',
    registrations: [{ status: 'PENDING' }], receipts: [], markedOffLedger: true, listed: [],
    xero: ['REGISTRATION_UNDECIDED', false], unlisted: ['REGISTRATION_UNDECIDED', false],
  },
  {
    name: 'a registration that SYNCED after the ledger was read',
    registrations: [{ syncedAt: AFTER_READ }], receipts: [], markedOffLedger: false, listed: [],
    xero: ['REGISTRATION_UNDECIDED', false], unlisted: ['REGISTRATION_UNDECIDED', false],
  },
  {
    name: 'THE GENUINE CHARGEBACK: our payment posted before the read and the ledger no longer lists it',
    registrations: [{}], receipts: [], markedOffLedger: true, listed: [],
    xero: ['GONE', true], unlisted: ['LEDGER_DID_NOT_LIST_PAYMENTS', true],
  },
  {
    name: 'our payment posted and the enumerating ledger STILL lists it',
    registrations: [{}], receipts: [], markedOffLedger: false, listed: ['pay-1'],
    xero: ['STILL_HELD', false], unlisted: ['LEDGER_DID_NOT_LIST_PAYMENTS', true],
  },
  {
    name: 'what posted covers only part of a total marked as paid off the ledger',
    registrations: [{ amount: 1 }], receipts: [], markedOffLedger: true, listed: [],
    xero: ['PART_COVERED_OFF_LEDGER', false], unlisted: ['PART_COVERED_OFF_LEDGER', false],
  },
]

function seed(c: Case, connector: string): void {
  state.rows = c.registrations.map((overrides) => registration(connector, overrides))
  state.receipts = c.receipts.map((id) => ({ id, orderId: 'so-1' }))
}

for (const c of CASES) {
  test(`the enumerating ledger — ${c.name}`, async () => {
    seed(c, 'xero')
    assert.deepEqual(await read('xero', new Set(c.listed), c.markedOffLedger), { verdict: c.xero[0], reverses: c.xero[1] })
  })

  test(`a ledger that lists no payments — ${c.name}`, async () => {
    seed(c, ACME_LEDGER)
    assert.deepEqual(await read(ACME_LEDGER, null, c.markedOffLedger), { verdict: c.unlisted[0], reverses: c.unlisted[1] })
  })
}

test('an EMPTY listing is an answer and a NULL one is not', async () => {
  state.rows = [registration(ACME_LEDGER)]
  state.receipts = []
  assert.equal((await read(ACME_LEDGER, new Set(), false)).verdict, 'GONE', 'the ledger listed its payments and ours is not one')
  assert.equal((await read(ACME_LEDGER, null, false)).verdict, 'LEDGER_DID_NOT_LIST_PAYMENTS', 'nothing was enumerated')
})

test('a null fence decides nothing for a ledger that lists no payments either', async () => {
  state.rows = [registration(ACME_LEDGER)]
  state.receipts = []
  assert.deepEqual(await read(ACME_LEDGER, null, false, false), { verdict: 'REGISTRATION_UNDECIDED', reverses: false })
})

test("one ledger's registrations say nothing about another ledger's read", async () => {
  // An in-flight Xero registration and the same order read by the other ledger's poller, and the reverse.
  state.rows = [registration('xero', { status: 'PENDING' })]
  state.receipts = []
  assert.equal((await read(ACME_LEDGER, null, false)).verdict, 'NOTHING_REGISTERED')
  assert.equal((await read('xero', null, false)).verdict, 'REGISTRATION_UNDECIDED', 'the control: the row is real')
  state.rows = [registration(ACME_LEDGER, { status: 'PENDING' })]
  assert.equal((await read('xero', null, false)).verdict, 'NOTHING_REGISTERED')
  assert.equal((await read(ACME_LEDGER, null, false)).verdict, 'REGISTRATION_UNDECIDED')
})
