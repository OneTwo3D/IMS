import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The section "Webshop checkouts to check" on Sync > Exceptions: what is shown, and only the buttons the server offers.

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {} }) } })
mock.module('next/link', { defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children) })
mock.module('@/components/providers/timezone-provider', { namedExports: { useFormatDateTime: () => (value: string) => `on ${value.slice(0, 10)}` } })
mock.module('@/components/auth/use-step-up-reauth', { namedExports: { useStepUpReauth: () => ({ promptReauth: async () => false, stepUpDialog: null }), isFreshAuthFailure: () => false } })
const clicks = new Map<string, () => void>()
const called: string[] = []
mock.module('@/components/ui/button', {
  namedExports: {
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => {
      if (onClick && typeof children === 'string') clicks.set(children, onClick)
      return React.createElement('button', null, children)
    },
  },
})
mock.module('@/app/actions/cart-checkouts', { namedExports: { cartCheckoutBusinessIdChecked: async () => void called.push('eori'), cartCheckoutChecked: async () => {}, cartCheckoutPaymentDealtWith: async () => {}, retryCartCheckoutCompletion: async () => {} } })

const row = (over: object = {}) => ({
  id: 'co-1', status: 'PAID', amountDue: '16.74', currency: 'GBP', startedAt: '2026-12-01T09:00:00.000Z', paidAt: '2026-12-02T09:00:00.000Z', attempts: 5,
  lastErrorCode: 'completion_failed', paymentProvider: 'dummy', paymentReference: 'dummy_co-1', orderId: null, orderNumber: null,
  sentence: 'The order could not be made.', offer: { retry: true, dealtWith: false, checked: false }, eoriToCheck: false, version: 'v', ...over,
})

async function render(rows: object[], total = rows.length, page = 0, initialNotice?: string) {
  const { CartCheckoutsSection } = await import('@/app/(dashboard)/sync/exceptions/cart-checkouts-section')
  return renderToStaticMarkup(React.createElement(CartCheckoutsSection, { data: { rows: rows as never, total, page, pageSize: 50 }, initialNotice }))
}
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1])

test('the section is not there when nothing is to be checked', async () => {
  assert.equal(await render([]), '')
})

test('a row shows the amount, checkout, time, provider, reference and sentence', async () => {
  const html = await render([row()])
  for (const text of ['Webshop checkouts to check (1)', '16.74 GBP', 'Checkout co-1', 'Paid on 2026-12-02', 'Payment provider dummy, reference dummy_co-1.', 'The order could not be made.', 'No button here refunds money', '“Try again” can take the customer’s payment', 'look that payment up at the payment provider']) {
    assert.ok(html.includes(text), text)
  }
  assert.ok((await render([row({ paidAt: null, paymentProvider: null })])).includes('Started on 2026-12-01. No payment provider.'))
})

test('only the offered actions have a button, and an order is linked', async () => {
  assert.deepEqual(buttons(await render([row()])), ['Try again'])
  assert.deepEqual(buttons(await render([row({ offer: { retry: false, dealtWith: true, checked: false } })])), ['Payment dealt with'])
  const html = await render([row({ orderId: 'so-9', orderNumber: 'S-9', offer: { retry: true, dealtWith: false, checked: true } })])
  assert.deepEqual(buttons(html), ['Try again', 'Checked'])
  assert.ok(html.includes('<a href="/sales/so-9">S-9</a>'))
})

test('a row with an EORI to check has its own button', async () => {
  const offer = { retry: false, dealtWith: false, checked: false }
  const order = { orderId: 'so-9', orderNumber: 'S-9', eoriToCheck: true }
  assert.deepEqual(buttons(await render([row({ ...order, offer })])), ['EORI number checked'])
  assert.deepEqual(buttons(await render([row({ ...order, offer: { ...offer, checked: true } })])), ['Checked', 'EORI number checked'])
})

test('"EORI number checked" only opens its dialog, which says that it ends the reminder and asks for no reason', async () => {
  await render([row({ orderId: 'so-9', orderNumber: 'S-9', eoriToCheck: true, offer: { retry: false, dealtWith: false, checked: false } })])
  assert.doesNotThrow(() => clicks.get('EORI number checked')!())
  assert.deepEqual(called, [])
  const { DIALOGS } = await import('@/app/(dashboard)/sync/exceptions/cart-checkouts-section')
  assert.match(DIALOGS.eoriChecked.text, /ends the reminder/)
  assert.equal(DIALOGS.eoriChecked.needsReason, false)
  assert.equal(DIALOGS.checked.needsReason, true)
})

test('more than one page has links', async () => {
  const html = await render([row()], 120, 1)
  assert.ok(html.includes('Checkouts 51 to 100 of 120') && html.includes('href="?ccPage=0"') && html.includes('href="?ccPage=2"'))
})

test('the payment still open is named in the dialog of "Payment dealt with"', async () => {
  const { dealtWithText } = await import('@/app/(dashboard)/sync/exceptions/cart-checkouts-section')
  assert.match(dealtWithText('PAYMENT_PENDING'), /cancel it at the payment provider first/)
  assert.doesNotMatch(dealtWithText('PAID'), /still open/)
})

test('the section stays while the notice of the last row stands', async () => {
  const html = await render([], 0, 0, 'Recorded. The checkout has ended.')
  assert.ok(html.includes('Recorded. The checkout has ended.') && html.includes('Webshop checkouts to check (0)'), html)
})
