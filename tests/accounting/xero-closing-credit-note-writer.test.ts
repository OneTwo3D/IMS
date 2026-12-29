import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * THE WRITER NEVER LETS A CLOSING TARGET STOP A CREDIT NOTE. The real `pushCreditNote`, the transport doubled: with the Rounding account mapped the
 * target is met by a Rounding line; unmapped (changed after queueing), or with the tax-rate list unreadable, the document posts as it would without it.
 */
const posted: Array<Record<string, unknown>> = []
let account: string | null = '860'
let ratesReadable = true
mock.module('@/lib/connectors/xero/api', { namedExports: {
  xeroGet: async () => ({ ok: true, status: 200, data: {} }),
  xeroPut: async () => ({ ok: true, status: 200, data: {} }),
  xeroPost: async (_path: string, body: Record<string, unknown>) => { posted.push(body); return { ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'C-1' }] } } },
} })
mock.module('@/lib/connectors/xero/contacts', { namedExports: { findOrCreateContact: async () => ({ success: true, contactId: 'ct' }) } })
mock.module('@/lib/connectors/xero/settings', { namedExports: { getXeroSettings: async () => ({ xero_rounding_difference_account: account }) } })
mock.module('@/lib/connectors/xero/tax-rate-lookup', { namedExports: { loadStoredXeroRateOf: async () => (ratesReadable ? { ok: true, rateOf: () => 20 } : { ok: false, error: 'unreadable' }) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })

const data = { creditNoteNumber: 'CN-9', contactName: 'C', date: '2026-12-29', currency: 'GBP', lines: [{ description: 'Widget', quantity: 1, unitAmount: 20.83, accountCode: '200', taxType: 'OUTPUT2' }], orderTotal: 24.96, closingTarget: { previous: null } }

async function push(over: Record<string, unknown> = {}) {
  posted.length = 0
  const { pushCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const result = await pushCreditNote({ ...data, ...over })
  return { result, lines: ((posted[0]?.LineItems ?? []) as Array<{ Description: string; UnitAmount: number }>).map((l) => [l.Description, l.UnitAmount]) }
}

test('the target is met by a Rounding line', async () => {
  account = '860'; ratesReadable = true
  const { result, lines } = await push()
  assert.equal(result.success, true)
  assert.deepEqual(lines, [['Widget', 20.83], ['Rounding adjustment', -0.04]])
})

test('no Rounding account any more, or no readable rate list: posted without the line, as before', async () => {
  for (const [mapped, readable] of [['', true], ['860', false]] as const) {
    account = mapped; ratesReadable = readable
    const { result, lines } = await push()
    assert.equal(result.success, true, result.error)
    assert.deepEqual(lines, [['Widget', 20.83]])
  }
})

test('a target that is not a closing one still refuses, as before', async () => {
  account = ''; ratesReadable = true
  const { result } = await push({ closingTarget: undefined })
  assert.equal(result.success, false)
  assert.equal(posted.length, 0)
})
