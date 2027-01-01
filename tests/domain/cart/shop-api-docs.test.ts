import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  ADDRESS_KEYS, CART_FAULT_WHYS, CART_TEXT_LIMITS, checkChannel, checkCurrencyCode, checkLines, checkNewOwner, checkPatch, checkVersion, CONTACT_KEYS,
  LINE_KEYS, MAX_CART_CODES, MAX_CART_LINES, MAX_CHANNEL, MAX_GIVEN, MAX_LINE_QUANTITY, type CartFault,
} from '../../../lib/domain/cart/basket/input'
import { CartCheckoutStatus } from '../../../app/generated/prisma/enums'
import { checkPayValues, checkStartValues, MAX_EXPECTED_TOTAL, MAX_HINT, MAX_RETURN_URL } from '../../../lib/domain/cart/checkout/input'
import type { CheckoutServiceCode } from '../../../lib/domain/cart/http/checkout-answers'
import { COUPON_WHY, LINE_WHY, REJECTIONS } from '../../../lib/domain/cart/comparison/trace-redaction'
import { SHOP_BODY_KEYS } from '../../../lib/domain/cart/http/dto'
import { SHOP_ERROR_STATUS } from '../../../lib/domain/cart/http/shop-route'
import { REASON_ORDER } from '../../../lib/domain/cart/quote/compute-quote'
import { ENGINE_VERSION } from '../../../lib/domain/cart/quote/types'
import { OPTION_SOURCES } from '../../../lib/domain/cart/providers/types'
import { ADDRESS_PART_NAMES, DELIVERY_TERMS, FEE_KINDS, PRICE_SOURCES, TAX_SCHEMES } from '../../../lib/domain/cart/quote/types'

/** docs/shop-api.md lists what a program needs to correct itself. Each list is compared with the code's, so that neither grows alone. */

const DOC = readFileSync('docs/shop-api.md', 'utf8')

/** The rows of the table under a `###` heading, as their cells without backticks. */
function table(heading: string): string[][] {
  const section = DOC.split(`\n### ${heading}\n`)[1]?.split(/\n##+ /)[0]
  assert.ok(section, `no section "${heading}"`)
  const rows = section.split('\n').filter((row) => row.startsWith('|'))
  // The first two are the header and its rule.
  return rows.slice(2).map((row) => row.split('|').slice(1, -1).map((cell) => cell.trim().replaceAll('`', '')))
}
const firstColumn = (heading: string) => table(heading).map((row) => row[0]!).sort()
const same = (heading: string, values: Iterable<string>) => assert.deepEqual(firstColumn(heading), [...values].sort(), heading)

test('every error code is listed with its status', () => {
  assert.deepEqual(Object.fromEntries(table('Error codes').map(([code, status]) => [code, Number(status)])), SHOP_ERROR_STATUS)
})

/** Every code of the services. The type check fails here when one is added, and when one is dropped. */
const CHECKOUT_SERVICE_CODES: Record<CheckoutServiceCode, true> = {
  not_found: true, order_gone: true, checkout_in_progress: true, basket_changed: true, total_changed: true, incomplete: true, out_of_stock: true,
  payment_under_review: true, cross_border_not_supported: true, gift_card_unavailable: true, store_credit_not_supported: true, no_exchange_rate: true, contact_missing: true, address_incomplete: true,
  kit_not_usable: true, stale: true, expired: true, payment_not_configured: true, already_paid: true, not_paid: true, failed: true,
  provider_unreachable: true,
}

test('every code of starting, paying and completing is listed with its status and what the caller can do', () => {
  same('Checkout codes', Object.keys(CHECKOUT_SERVICE_CODES))
  for (const [code, status, todo] of table('Checkout codes')) {
    assert.equal(Number(status), SHOP_ERROR_STATUS[code as CheckoutServiceCode], code)
    assert.ok((todo?.length ?? 0) > 20, `${code}: what the caller can do`)
  }
})

test('every state of a checkout is listed', () => {
  same('Checkout states', Object.values(CartCheckoutStatus))
})

test('every why code, incomplete reason and rejected-code reason is listed', () => {
  same('Fault `why` codes', CART_FAULT_WHYS)
  same('Incomplete reasons', Object.keys(REASON_ORDER))
  same('Why a line is refused', Object.keys(LINE_WHY))
  same('Why a code cannot be priced', Object.keys(COUPON_WHY))
  same('Missing address parts', ADDRESS_PART_NAMES)
  same('Rejected codes', Object.keys(REJECTIONS))
  for (const row of table('Incomplete reasons')) assert.ok((row[1]?.length ?? 0) > 20, `${row[0]}: what the caller can do`)
})

test('the accepted keys of each body, address and contact are listed', () => {
  assert.deepEqual(
    Object.fromEntries(table('Request bodies').map(([call, keys]) => [call, keys!.split(', ').filter((key) => key !== 'none').sort()])),
    {
      'POST /carts': [...SHOP_BODY_KEYS.create].sort(), 'PATCH /carts/:id': [...SHOP_BODY_KEYS.patch].sort(),
      'PUT /carts/:id/lines': [...SHOP_BODY_KEYS.lines].sort(), 'POST /carts/:id/quote': [],
      'POST /carts/:id/checkout': [...SHOP_BODY_KEYS.checkout].sort(), 'POST /checkouts/:id/pay': [...SHOP_BODY_KEYS.pay].sort(),
      'POST /checkouts/:id/complete': [],
      'shipTo, billTo': [...ADDRESS_KEYS].sort(), contact: [...CONTACT_KEYS].sort(), 'each of lines': [...LINE_KEYS].sort(),
    },
  )
})

test('the limits are the code\'s', () => {
  const { customerId, productId, name, email, phone, businessId, addressPart, optionId, code } = CART_TEXT_LIMITS
  assert.deepEqual(Object.fromEntries(table('Limits').map(([what, limit]) => [what, Number(limit)])), {
    lines: MAX_CART_LINES, quantity: MAX_LINE_QUANTITY, codes: MAX_CART_CODES, 'one code': code, customerId, productId, 'contact.name': name,
    'contact.email': email, 'contact.phone': phone, 'vatNumber, eori': businessId, 'each address part': addressPart, shippingOptionId: optionId,
    channel: MAX_CHANNEL, 'lines as sent': MAX_GIVEN.lines, 'codes as sent': MAX_GIVEN.codes,
    expectedTotal: MAX_EXPECTED_TOTAL, returnUrl: MAX_RETURN_URL, hint: MAX_HINT,
  })
})

test('the values of a quote\'s closed lists are listed', () => {
  same('Where a price comes from', PRICE_SOURCES)
  same('Fee kinds', FEE_KINDS)
  same('Shipping option sources', OPTION_SOURCES)
  same('Tax schemes', TAX_SCHEMES)
  same('Delivery terms', DELIVERY_TERMS)
})

/** Every `field` the basket's checks can name: each is given something wrong. A position is written N. */
function namedFields(): string[] {
  const faults: CartFault[] = []
  checkVersion(0, faults)
  checkCurrencyCode('x', faults)
  checkChannel('X', faults)
  checkNewOwner({ kind: 'customer', customerId: ' ' }, faults)
  checkLines('x', faults)
  checkLines([1, { productId: '', quantity: 0 }], faults)
  const wrong = Object.fromEntries(ADDRESS_KEYS.map((key) => [key, 7]))
  checkPatch({
    currency: 'x', customerType: 'x', vatNumber: 7, eori: 7, shippingOptionId: 7, contact: Object.fromEntries(CONTACT_KEYS.map((key) => [key, 7])),
    shipTo: wrong, billTo: wrong, codes: [7],
  }, faults)
  for (const key of ['contact', 'shipTo', 'billTo', 'codes']) checkPatch({ [key]: 7 }, faults)
  faults.push(...checkStartValues({}), ...checkPayValues({ returnUrl: 7, hint: 7 }, true).faults)
  // The service calls the version by its argument; the API answers `version`. `body` is the route's own.
  return [...new Set(['body', ...faults.map(({ field }) => field.replace('expectedVersion', 'version').replace(/\.\d+/, '.N'))])]
}

test('every field a fault can name is listed', () => {
  same('Fault `field` paths', namedFields())
})

test('the example quote shows the engine version of the code', () => {
  const shown = [...DOC.matchAll(/"engineVersion": (\d+)/g)].map((match) => Number(match[1]))
  assert.ok(shown.length > 0)
  assert.deepEqual(shown, shown.map(() => ENGINE_VERSION))
})
