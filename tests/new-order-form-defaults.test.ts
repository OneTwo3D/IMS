import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { orderFormVatDefault, vatPicksNoLongerHold } from '../lib/tax/order-form-vat.ts'

/** The New Order form's defaults: the VAT rate it starts with, the customer search box, and that a copy is left as it was. */

const el = React.createElement
const passThrough = ({ children }: { children?: React.ReactNode }) => el(React.Fragment, null, children)
const nothing = async () => ({})
mock.module('next/navigation', { namedExports: { useRouter: () => ({ push() {}, replace() {}, refresh() {} }), useSearchParams: () => new URLSearchParams() } })
mock.module('next/link', { defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => el('a', { href }, children) })
mock.module('@/components/ui/dialog', { namedExports: { Dialog: passThrough, DialogContent: passThrough, DialogHeader: passThrough, DialogTitle: passThrough, DialogFooter: passThrough } })
mock.module('@/app/actions/sales', { namedExports: { createSalesOrder: nothing, updateSalesOrder: nothing } })
mock.module('@/app/actions/customers', { namedExports: { searchOrderFormCustomers: async () => [], getOrderFormCustomer: nothing, createCustomer: nothing, updateCustomer: nothing, findCustomerDuplicates: async () => [] } })
mock.module('@/components/inventory/use-product-picker-search', { namedExports: { useProductPickerSearch: () => ({ results: [], searching: false, stockLevels: {}, avgCogs: null }) } })
mock.module('@/components/inventory/product-link', { namedExports: { ProductLink: ({ sku }: { sku: string }) => el('span', null, sku) } })
mock.module('@/components/providers/base-currency-provider', { namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) } })
mock.module('@/components/currencies/use-form-fx-rate', { namedExports: { useFormFxRate: () => ({ fx: { state: 'base' }, load() {} }) } })

const rate = (id: string, name: string, value: number, countryCode: string | null, extra: Record<string, unknown> = {}) => ({
  id, name, rate: value, countryCode, taxCategory: 'STANDARD' as const, usedFor: 'SALES', active: true, reverseCharge: false,
  accountingTaxType: value > 0 ? 'OUTPUT2' : 'ZERORATEDOUTPUT', isCompound: false, reportingCategory: null, components: [], ...extra,
})
const UK = rate('uk', 'UK Standard', 0.2, 'GB')
const REDUCED = rate('red', 'UK Reduced', 0.05, 'GB', { taxCategory: 'REDUCED' })
const ZERO = rate('zero', 'Zero Rated', 0, null)
const RC = rate('rc', 'Reverse Charge', 0, 'DE', { reverseCharge: true, accountingTaxType: 'ECOUTPUT' })
const RATES = [UK, REDUCED, ZERO, RC]
const line = (taxRateId: string | null, value: number, charged = true) => ({ taxRateId, rate: value, charged })
const vat = (lines: Array<ReturnType<typeof line> & { giftCard?: boolean }>, destinationCountry = 'GB') => orderFormVatDefault({ lines, rates: RATES, destinationCountry })

test('the order takes the one rate its charged products are on, and never guesses between two', () => {
  assert.deepEqual(vat([line('uk', 0.2), line('uk', 0.2)]), { kind: 'goods-rate', taxRateId: 'uk', name: 'UK Standard', rate: 0.2 })
  assert.equal(vat([line('uk', 0.2), line('red', 0.05)]).kind, 'choose')
  assert.equal(vat([line('uk', 0.2), line(null, 0)]).kind, 'choose', 'a line with no rate is not passed over')
  assert.equal(vat([line('rc', 0)], 'DE').kind, 'choose', 'reverse charge is left to the person, as on shipping')
  assert.equal(vat([line('zero', 0)], 'US').kind, 'export')
  assert.equal(vat([]).kind, 'no-lines')
  assert.equal(vat([line('uk', 0.2, false)]).kind, 'goods-rate', 'before a price is typed')
  assert.equal(vat([line('uk', 0.2), line('red', 0.05, false)]).kind, 'goods-rate', 'an uncharged line has no say')
})

test('hand-picked rates stop holding when the destination or a chosen customer changes, and never on an edit or a copy', () => {
  const same = { fresh: true, previousCustomerId: 'a', nextCustomerId: 'a', previousDestination: 'GB', nextDestination: 'GB' }
  assert.equal(vatPicksNoLongerHold(same), false)
  assert.equal(vatPicksNoLongerHold({ ...same, previousCustomerId: '' }), false, 'the first customer, same country')
  assert.equal(vatPicksNoLongerHold({ ...same, nextCustomerId: 'b' }), true)
  assert.equal(vatPicksNoLongerHold({ ...same, nextDestination: 'DE' }), true)
  assert.equal(vatPicksNoLongerHold({ ...same, fresh: false, nextCustomerId: 'b', nextDestination: 'DE' }), false)
})

async function renderForm(props: Record<string, unknown> = {}) {
  const { SoFormDialog } = await import('../app/(dashboard)/sales/so-form.tsx')
  return renderToStaticMarkup(el(SoFormDialog, {
    warehouses: [], allocatableWarehouseIds: [], currencies: [], taxRates: RATES, customers: [], stockLevels: {}, avgCogs: null,
    users: [{ id: 'u1', name: 'Pat Staff', email: 'pat@example.test' }], currentUserName: 'Pat Staff', companyHomeCountry: 'GB', onClose: () => {}, ...props,
  } as never))
}

test('a new order does not start on No VAT: it says the rate, where the country came from, and has a labelled search box', async () => {
  const html = await renderForm()
  assert.doesNotMatch(html, /No VAT<\/option>/)
  assert.match(html, /<option value="" selected="">Automatic: UK Standard/)
  assert.match(html, /VAT is worked out for United Kingdom \(from your company&#x27;s country: no customer is chosen yet\)/)
  assert.match(html, /<label[^>]*for="so-customer"/)
  assert.match(html, /<input id="so-customer"[^>]*role="combobox"[^>]*aria-expanded="false"/)
  assert.match(html, /aria-label="New customer"/)
})

test('a destination with no rate of its own says which general rate is used', async () => {
  const html = await renderForm({ companyHomeCountry: 'FR' })
  assert.match(html, /No sales VAT rate for FR; the general rate Zero Rated 0% is used\./)
})

test('a copied order keeps its own customer, VAT rate, prices and rep, and gets none of the new-order defaults', async () => {
  const cloneFrom = {
    id: 'src', displayOrderNumber: 'SO-9', customerId: 'c9', customerName: 'Copy Customer', customerEmail: 'copy@example.test',
    billingAddress: { country: 'GB' }, shippingAddress: { country: 'GB' }, currency: 'GBP', fxRateToBase: 1, shipFromWarehouseId: null, salesRep: 'Pat Staff',
    taxRateName: 'UK Reduced', taxRatePercent: 0.05, amountsIncludeVat: true, shippingForeign: 0, totalForeign: 10.5, discountAmount: 0, discountStr: null,
    lines: [{ id: 'l1', productId: 'p1', sku: 'COPY-1', description: 'Copied', qty: 1, unitPriceForeign: 10.5, discountAmount: 0, discountStr: null, taxRateId: 'red', taxRatePercent: 0.05, taxRateName: 'UK Reduced', taxForeign: 0.5, giftCard: false }],
  }
  const html = await renderForm({ cloneFrom, customers: [{ id: 'c9', fullName: 'Copy Customer', company: 'Copy Ltd', email: 'copy@example.test', billingAddress: null, shippingAddress: null }] })
  assert.match(html, /value="Copy Customer \(Copy Ltd\)"/)
  assert.match(html, /<option value="red" selected="">UK Reduced/)
  assert.match(html, /value="10\.5"/)
  assert.doesNotMatch(html, /Automatic:|order-vat-note|order-vat-changed/)
})

test('an order shows a clear button only while there is a customer to clear', async () => {
  const order = { id: 'o', status: 'DRAFT', customerId: null, customerName: 'Typed Name', currency: 'GBP', fxRateToBase: 1, salesRep: null, lines: [], shippingForeign: 0, discountAmount: 0, discountStr: null, taxRateName: null, amountsIncludeVat: false }
  const unlinked = await renderForm({ order })
  assert.match(unlinked, /value="Typed Name"/)
  assert.doesNotMatch(unlinked, /aria-label="Clear customer"/)
  assert.match(await renderForm({ order: { ...order, customerId: 'c1' } }), /aria-label="Clear customer"/)
})

test('changing the customer keeps the net of shipping and fees when the automatic rate moves, and an unlinked edit says so', () => {
  const form = readFileSync('app/(dashboard)/sales/so-form.tsx', 'utf8')
  const handler = form.slice(form.indexOf('function handleCustomerChange('), form.indexOf('async function takeExistingCustomer('))
  assert.match(handler, /if \(pricesIncludeVat && \(droppedRate \|\| !selectedTaxRate\)\) \{/)
  assert.match(handler, /shippingRateDecision\(nextLines, taxRates, newDest, /)
  assert.match(handler, /setShippingAmount\(\(prev\) => rescaleGrossAmount\(prev, amountRate, to\)\)/)
  assert.match(handler, /setFees\(.*rescaleGrossAmount\(f\.amount, amountRate, to\)/)
  assert.match(form, /!fresh && openedCustomerId && !customerId && \(/)
})

test('a representative the order already has is shown though no longer choosable', async () => {
  const order = { id: 'o', status: 'DRAFT', customerId: null, customerName: 'A', currency: 'GBP', fxRateToBase: 1, salesRep: 'Gone Person', lines: [], shippingForeign: 0, discountAmount: 0, discountStr: null, taxRateName: null, amountsIncludeVat: false }
  assert.match(await renderForm({ order }), /<option value="Gone Person" selected="">Gone Person \(not an active user\)/)
})

test('the form sends the automatic rate it shows, and refuses a new line with no VAT rate at all', () => {
  const form = readFileSync('app/(dashboard)/sales/so-form.tsx', 'utf8')
  assert.match(form, /taxRateName: selectedTaxRate\?\.name \?\? autoRate\?\.name,/)
  assert.match(form, /if \(unratedMessage\) \{ setError\(unratedMessage\); return \}/)
  const help = readFileSync('help-docs/sales.md', 'utf8')
  assert.match(help, /starts on \*\*Automatic\*\*/)
})
