import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// What the customer page, the inventory empty state and /inventory/new offer the operator.
const redirects: string[] = []
mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
    useSearchParams: () => new URLSearchParams(),
    redirect: (to: string) => { redirects.push(to) },
  },
})
mock.module('next/link', {
  defaultExport: ({ children, href, ...props }: { children?: React.ReactNode; href: string }) =>
    React.createElement('a', { href, ...props }, children),
})
mock.module('@/app/actions/customers', {
  namedExports: { createCustomer: async () => ({}), updateCustomer: async () => ({}), findCustomerDuplicates: async () => [], anonymiseCustomer: async () => ({}) },
})
mock.module('@/app/actions/customer-identity', { namedExports: { getErasureResumeListsAction: async () => ({ open: false }) } })
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', {
  namedExports: { useFormatDateTime: () => (iso: string) => iso },
})

const CUSTOMER = {
  id: 'c1', firstName: 'Ada', lastName: 'Example', fullName: 'Ada Example', email: 'ada@example.test', phone: '01223 000 000',
  company: null, taxNumber: null, billingAddress: null, shippingAddress: { line1: '2 Delivery Road', postcode: 'CB1 2AB' },
  notes: null, active: true, orderCount: 1, lifetimeValueBase: 0, lifetimeValueUpperBound: false, lifetimeValueIndeterminate: false,
  currentYearSalesBase: 0, currentYearSalesBound: 'exact' as const, lastOrderAt: null, createdAt: '2026-01-01T00:00:00.000Z', gdprAnonymisedAt: null,
  totalTurnoverBase: 0, annualTurnoverBase: {}, annualTurnoverBound: {},
  orders: [{ id: 'o1', orderNumber: 'SO-1', status: 'DRAFT', refundStatus: 'NONE', currency: 'GBP', totalForeign: 1, totalBase: 1, createdAt: '2026-01-02T00:00:00.000Z', lineCount: 1 }],
}

async function customerPage(props: Record<string, unknown>) {
  const { CustomerDetailClient } = await import('@/app/(dashboard)/sales/contacts/[id]/customer-detail-client')
  return renderToStaticMarkup(React.createElement(CustomerDetailClient, { customer: CUSTOMER, ...props } as never))
}

test('customer page: Edit, New order, both addresses, mail and phone links, same-tab order links', async () => {
  const html = await customerPage({ canEdit: true })
  assert.ok(html.includes('>Edit</button>'))
  assert.ok(html.includes('href="/sales?newOrderFor=c1"'))
  assert.ok(html.includes('href="mailto:ada@example.test"'))
  assert.ok(html.includes('href="tel:01223000000"'))
  assert.ok(html.includes('Billing address') && html.includes('Shipping address') && html.includes('2 Delivery Road'))
  assert.ok(html.includes('href="/sales/o1"'))
  assert.ok(!html.includes('target="_blank"'))
  assert.ok(html.includes('aria-label="More actions"') && !html.includes('GDPR Anonymise'), 'anonymise is behind the menu')
})

test('customer page: no Edit or New order without sales.create, and no New order for an inactive customer', async () => {
  const readOnly = await customerPage({})
  assert.ok(!readOnly.includes('>Edit</button>') && !readOnly.includes('newOrderFor'))
  const inactive = await customerPage({ canEdit: true, customer: { ...CUSTOMER, active: false } })
  assert.ok(inactive.includes('>Edit</button>') && !inactive.includes('newOrderFor'))
})

test('the customer form sends an emptied field as empty so that it is cleared, and an untouched empty one not at all', async () => {
  const { optionalFieldValue } = await import('@/app/(dashboard)/sales/contacts/customer-form-dialog')
  assert.equal(optionalFieldValue('', 'old@example.test'), '')
  assert.equal(optionalFieldValue('', null), undefined)
  assert.equal(optionalFieldValue('new', null), 'new')
})

test('/inventory/new opens the Add Product dialog on the list', async () => {
  const { default: NewProductPage } = await import('@/app/(dashboard)/inventory/new/page')
  NewProductPage()
  assert.deepEqual(redirects, ['/inventory?create=1'])
})

test('the empty product list links to the Add Product dialog, for users who may add products', async () => {
  const { ProductTable } = await import('@/components/inventory/product-table')
  const render = (canEdit: boolean) => renderToStaticMarkup(React.createElement(ProductTable, { products: [], total: 0, page: 1, pageSize: 50, searchParams: {}, canEdit }))
  assert.ok(render(true).includes('href="/inventory?create=1"'))
  assert.ok(!render(false).includes('Add one'))
})
