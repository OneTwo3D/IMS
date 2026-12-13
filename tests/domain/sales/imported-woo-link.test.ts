import assert from 'node:assert/strict'
import test from 'node:test'

import { hasImportedWooLink, isImportedWooLink, nonHandLinkedConnectors } from '@/lib/domain/sales/imported-woo-link'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'
import { orderDiscountReversal } from '@/lib/domain/sales/refund-line-net'
import { isInvoicedOrder } from '@/lib/domain/sales/invoiced-revenue-basis'
import { deriveInvoicingState } from '@/lib/domain/sales/invoicing-state'
import { invoiceNumberIsExternallySupplied } from '@/lib/domain/accounting/sales-invoice-number'
import { normalizeOrderDiscountBase } from '@/lib/sales-currency'

const imported = { connector: 'woocommerce', handLinked: false }
const handMade = { connector: 'woocommerce', handLinked: true }

// [mutation: drop the handLinked clause, or treat a missing flag as hand-linked]
test('only a woocommerce link that was not joined by hand is an imported link', () => {
  assert.equal(isImportedWooLink(imported), true)
  assert.equal(isImportedWooLink({ connector: 'woocommerce', handLinked: null }), true)
  assert.equal(isImportedWooLink(handMade), false)
  assert.equal(isImportedWooLink({ connector: 'other', handLinked: false }), false)
  assert.equal(hasImportedWooLink([handMade]), false)
  assert.equal(hasImportedWooLink([handMade, imported]), true)
  assert.equal(hasImportedWooLink(null), false)
  assert.deepEqual(nonHandLinkedConnectors([handMade, { connector: 'other', handLinked: false }]), ['other'])
})

test('a hand-linked order keeps the GROSS basis its VAT-inclusive prices were typed in (invoice builder, reconciliation, clone)', () => {
  assert.equal(storedAmountsIncludeVat({ pricesIncludeVat: true, shoppingLinks: [handMade] }), true)
  assert.equal(storedAmountsIncludeVat({ pricesIncludeVat: true, shoppingLinks: [imported] }), false)
  assert.equal(storedAmountsIncludeVat({ pricesIncludeVat: false, shoppingLinks: [handMade] }), false, 'the flag still decides for a hand-linked order')
})

test('credit note amount: the discount reversal strips VAT from a hand-linked order\'s gross discount, and not from an imported order\'s net one', () => {
  const base = { discountAmount: 12, vatRate: 0.2, orderSaleNet: 100, priorSaleNet: 0, priorDiscountForeign: 0, priorDiscountBase: 0, refundedSaleNet: 100, fxRateToBase: 1, minorUnits: 2 }
  const hand = orderDiscountReversal({ ...base, amountsIncludeVat: storedAmountsIncludeVat({ pricesIncludeVat: true, shoppingLinks: [handMade] }) })
  const woo = orderDiscountReversal({ ...base, amountsIncludeVat: storedAmountsIncludeVat({ pricesIncludeVat: true, shoppingLinks: [imported] }) })
  assert.equal(hand.foreign, 10, 'gross 12.00 discount is 10.00 net')
  assert.equal(woo.foreign, 12, 'a WooCommerce discount is already net')
})

test('reporting discount weighting follows the basis: hand-linked behaves as a manual order, imported as WooCommerce', () => {
  const order = { fxRateToBase: 2, pricesIncludeVat: true, taxRatePercent: 0.2, discountAmount: 20 }
  const lines = [{ totalBase: 100, taxRate: { rate: 0.2 } }]
  const manual = normalizeOrderDiscountBase({ ...order, shoppingLinks: [] }, lines)
  assert.equal(normalizeOrderDiscountBase({ ...order, shoppingLinks: [handMade] }, lines), manual)
  assert.equal(normalizeOrderDiscountBase({ ...order, shoppingLinks: [imported] }, lines), 10)
})

test('a hand-linked order\'s own invoice number is not a Xeroom number: not invoiced revenue, not FULLY_INVOICED by link', () => {
  assert.equal(isInvoicedOrder({ status: 'SHIPPED', invoiceNumber: 'INV-9', shoppingLinks: [handMade] }), false)
  assert.equal(isInvoicedOrder({ status: 'SHIPPED', invoiceNumber: 'INV-9', shoppingLinks: [imported] }), true)
  assert.equal(isInvoicedOrder({ status: 'SHIPPED', invoiceNumber: 'INV-9', accountingInvoiceId: 'x', shoppingLinks: [handMade] }), true)
  assert.equal(invoiceNumberIsExternallySupplied(nonHandLinkedConnectors([handMade])), false)
  const evidence = { accountingInvoiceId: null, invoiceNumber: 'INV-9', orderedQuantity: 1, rows: [] }
  assert.equal(deriveInvoicingState({ ...evidence, linkedConnectors: nonHandLinkedConnectors([handMade]) }), 'NOT_INVOICED')
  assert.equal(deriveInvoicingState({ ...evidence, linkedConnectors: nonHandLinkedConnectors([imported]) }), 'FULLY_INVOICED')
})
