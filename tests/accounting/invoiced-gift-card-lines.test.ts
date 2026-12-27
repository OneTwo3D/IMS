import assert from 'node:assert/strict'
import test from 'node:test'
import { invoicedGiftCardVerdict, type GiftCardMatchLine } from '../../lib/domain/sales/invoiced-gift-card-lines'

const orderLine = (patch: Partial<GiftCardMatchLine> = {}): GiftCardMatchLine => ({ sku: 'GIFT', description: 'Gift card', qty: '1', unitPriceForeign: '50', taxRateId: null, taxForeign: '0', wclcFeeKind: null, ...patch })
const posted = (patch: Record<string, unknown> = {}) => ({ itemCode: 'GIFT', description: 'Gift card', quantity: 1, unitAmount: 50, ...patch })
const card = (patch: Record<string, unknown> = {}) => posted({ noTaxKind: 'gift-card-no-tax', ...patch })
const widget = { itemCode: 'WIDGET', description: 'Widget', quantity: 1, unitAmount: 100 }

test('[invoiced gift card] the invoice says which item code is a gift card', () => {
  assert.equal(invoicedGiftCardVerdict({ lines: [widget, card()] }, orderLine()), 'gift-card')
  assert.equal(invoicedGiftCardVerdict({ lines: [widget, card()] }, orderLine({ sku: 'WIDGET', description: 'Widget', unitPriceForeign: '100' })), 'other')
})

test('[invoiced gift card] no invoice, or one with no gift card line: nothing is a card, whatever its name', () => {
  assert.equal(invoicedGiftCardVerdict(null, orderLine()), 'other')
  assert.equal(invoicedGiftCardVerdict({ lines: [widget, posted()] }, orderLine()), 'other')
})

test('[invoiced gift card] a line with a rate, tax or fee marker is never a card', () => {
  for (const patch of [{ taxRateId: 'r' }, { taxForeign: '1' }, { wclcFeeKind: 'uhf' }]) assert.equal(invoicedGiftCardVerdict({ lines: [card()] }, orderLine(patch)), 'other')
})

test('[invoiced gift card] an invoice line without an item code is matched on its description', () => {
  assert.equal(invoicedGiftCardVerdict({ lines: [widget, card({ itemCode: undefined })] }, orderLine()), 'gift-card')
})

test('[invoiced gift card] a line the invoice cannot be matched to is uncertain', () => {
  assert.equal(invoicedGiftCardVerdict({ lines: [widget, card()] }, orderLine({ sku: 'OTHER', description: 'Renamed' })), 'uncertain')
})

test('[invoiced gift card] the same item as a card and not: price and quantity decide, else uncertain', () => {
  assert.equal(invoicedGiftCardVerdict({ lines: [card(), posted({ unitAmount: 20 })] }, orderLine()), 'gift-card')
  assert.equal(invoicedGiftCardVerdict({ lines: [card(), posted({ unitAmount: 20 })] }, orderLine({ unitPriceForeign: '20' })), 'other')
  assert.equal(invoicedGiftCardVerdict({ lines: [card(), posted()] }, orderLine()), 'uncertain')
  assert.equal(invoicedGiftCardVerdict({ lines: [card(), posted()] }, orderLine({ unitPriceForeign: '7' })), 'uncertain')
})
