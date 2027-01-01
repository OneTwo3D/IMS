import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SalesInvoiceDiscountSplitTaxCodeError, SalesInvoiceDiscountSplitError, SalesInvoiceDoesNotReconcileError, SalesInvoiceExtraNotMappedError, SalesInvoiceReverseChargeSwapNotSetError,
} from '@/lib/domain/sales/sales-invoice-reconciliation'

// These refusals are shown after an import, an order edit, a webshop completion and Build again, so they say nothing about moving an order.
test('a refused invoice names the screen that holds the setting, in words true for every caller', () => {
  const settings = [new SalesInvoiceExtraNotMappedError('shipping', 5, 'GBP'), new SalesInvoiceExtraNotMappedError('discount', 5, 'GBP'), new SalesInvoiceReverseChargeSwapNotSetError('GBP')]
  for (const [i, pattern] of [/Shipping Income/, /Discounts Given/, /Reverse-charge tax types/].entries()) {
    assert.match(settings[i]!.message, /under Integrations, Xero, Accounts/)
    assert.match(settings[i]!.message, pattern)
    assert.doesNotMatch(settings[i]!.message, /Settings, Accounting/)
  }
  const all = [...settings, new SalesInvoiceDiscountSplitError(5, 'GBP'), new SalesInvoiceDiscountSplitTaxCodeError('No code.', 'GBP'), new SalesInvoiceDoesNotReconcileError({ expected: 1, orderTotal: 2, difference: -1 }, 'GBP')]
  for (const error of all) {
    assert.doesNotMatch(error.message, /moved/, error.name)
    assert.match(error.message, /not queued/, error.name)
  }
})
