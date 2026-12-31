/**
 * A sold gift card is money owed, not a sale: its line posts to the gift card liability account, and it is in no deferred revenue. The pure
 * rules; the importer, edit, refund and batch paths are tests/concurrency/gift-card-liability-account.concurrent.test.ts.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GIFT_CARD_SOLD_ACCOUNT_SETTING, giftCardLinesProblem, giftCardSoldAccountCode, giftCardSoldAccountProblem, refundedGiftCardAccount,
} from '../../lib/domain/accounting/gift-card-sold-account'
import { goodsRefundsOf, revenueBearingLines, revenueDeferralAmount, revenueDeferralGrossAmount } from '../../lib/domain/accounting/daily-batch-discount-fence'
import { applyEuVatTreatment } from '../../lib/domain/accounting/eu-vat-treatment'

const ACCOUNTS = { salesAccount: '200', storeCreditSoldAccount: '816' }

test('the liability account: missing or the Sales account is a problem naming the setting, never a fallback to Sales', () => {
  assert.equal(giftCardSoldAccountProblem(ACCOUNTS), null)
  assert.equal(giftCardSoldAccountCode(ACCOUNTS), '816')
  for (const storeCreditSoldAccount of [null, undefined, '', '  ', '200', ' 200 ']) {
    const accounts = { salesAccount: '200', storeCreditSoldAccount }
    assert.match(giftCardSoldAccountProblem(accounts) ?? '', new RegExp(GIFT_CARD_SOLD_ACCOUNT_SETTING))
    assert.equal(giftCardSoldAccountCode(accounts), '')
  }
})

test('a document is refused for a card without an account or with VAT; one that sells no card never is', () => {
  const none = { salesAccount: '200', storeCreditSoldAccount: null }
  assert.equal(giftCardLinesProblem([{ giftCard: false, name: 'a', tax: 1 }, { giftCard: null, name: 'b', tax: 0 }, { name: 'c', tax: 0 }], none), null)
  assert.match(giftCardLinesProblem([{ giftCard: true, name: 'Card', tax: 0 }], none) ?? '', new RegExp(GIFT_CARD_SOLD_ACCOUNT_SETTING))
  assert.match(giftCardLinesProblem([{ giftCard: true, name: 'Card', tax: 2 }], ACCOUNTS) ?? '', /carries VAT/)
  assert.equal(giftCardLinesProblem([{ giftCard: true, name: 'Card', tax: 0 }], ACCOUNTS), null)
})

test('a refunded card goes back to the account its invoice used', () => {
  const base = { invoicePosted: true, recordPending: false, queuedAccounts: null, accounts: ACCOUNTS }
  assert.deepEqual(refundedGiftCardAccount({ ...base, posted: { giftCardAccounts: ['817'] } }), { account: '817' })
  assert.deepEqual(refundedGiftCardAccount({ ...base, posted: {} }), { account: '200' }, 'an invoice from before this rule booked the card to Sales')
  for (const posted of [{ giftCardAccounts: ['816', '817'] }, null]) {
    const result = refundedGiftCardAccount({ ...base, posted })
    assert.ok('problem' in result && result.handPost === true)
  }
  const pending = refundedGiftCardAccount({ ...base, posted: null, recordPending: true })
  assert.ok('problem' in pending && pending.handPost === undefined, 'a retry can succeed once the update has posted')
  const unposted = { ...base, invoicePosted: false, posted: null }
  assert.deepEqual(refundedGiftCardAccount({ ...unposted, queuedAccounts: ['817'] }), { account: '817' })
  assert.deepEqual(refundedGiftCardAccount(unposted), { account: '816' })
  assert.ok('problem' in refundedGiftCardAccount({ ...unposted, accounts: { salesAccount: '200' } }))
})

type Line = { totalBase: number; giftCard?: boolean | null }
const order = (lines: Line[], refunds: Array<{ totalBase: number; totalsBasis: string; lines?: Array<{ totalBase: number; salesOrderLine?: { giftCard: boolean | null } | null }> }> = []) => ({
  id: 'o1', subtotalBase: lines.reduce((s, l) => s + l.totalBase, 0), shippingBase: 0, discountAmount: 0, pricesIncludeVat: false, taxRatePercent: null, shoppingLinks: [], lines, refunds,
}) as never

test('nothing of a gift card is deferred: a card-only order defers 0, a mixed order its goods', () => {
  assert.equal(revenueDeferralGrossAmount(order([{ totalBase: 50, giftCard: true }])), 0)
  assert.equal(revenueDeferralGrossAmount(order([{ totalBase: 100 }, { totalBase: 50, giftCard: true }])), 100)
  assert.equal(revenueDeferralGrossAmount(order([{ totalBase: 100 }, { totalBase: 50, giftCard: null }])), 150, 'null is not a card')
  assert.deepEqual(revenueBearingLines([{ totalBase: 100 }, { totalBase: 50, giftCard: true }]), [{ totalBase: 100 }])
  assert.equal(revenueBearingLines([{ totalBase: 50, giftCard: true }]).length, 1, 'a card-only order keeps its line, for a deferral stored before this rule')
})

test('a refund of a card takes nothing out of the deferral; a refund of goods does', () => {
  const lines: Line[] = [{ totalBase: 100 }, { totalBase: 50, giftCard: true }]
  const refunds = [{ totalBase: 90, totalsBasis: 'NET', lines: [{ totalBase: 50, salesOrderLine: { giftCard: true } }, { totalBase: 40, salesOrderLine: { giftCard: false } }] }]
  assert.equal(revenueDeferralAmount(order(lines, refunds)), 60)
  const plain = { lines: [{ giftCard: false }], refunds }
  assert.equal(goodsRefundsOf(plain), refunds, 'an order that sold no card is passed through untouched')
})

test('the EU VAT treatment leaves a gift card line on the account it was built with', () => {
  const treated = applyEuVatTreatment({
    currency: 'EUR', lineAmountsIncludeTax: false,
    lines: [
      { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'OUTPUT_CHARGED' },
      { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '816', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' },
    ],
  }, {
    route: { kind: 'scheme', regime: 'IOSS', vatAccount: '821', vatAmount: '19.00', schemePostingTaxType: 'ZERORATEDOUTPUT', vatDescription: 'IOSS VAT' },
    lineKinds: ['goods', 'goods'], feeAccount: '232', roundingAccount: '860', lineTax: ['0', '0'], schemePostingTypeProblem: null, orderTotal: '144.00',
  })
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  assert.equal(treated.payload.lines.find((line) => line.noTaxKind === 'gift-card-no-tax')?.accountCode, '816')
})
