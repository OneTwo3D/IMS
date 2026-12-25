import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { ADDRESS_KEYS, CART_FAULT_WHYS, CART_TEXT_LIMITS, CONTACT_KEYS, MAX_CART_CODES, MAX_CART_LINES, MAX_LINE_QUANTITY } from '../../../lib/domain/cart/basket/input'
import { COUPON_WHY, LINE_WHY, REJECTIONS } from '../../../lib/domain/cart/comparison/trace-redaction'
import { SHOP_BODY_KEYS } from '../../../lib/domain/cart/http/dto'
import { SHOP_ERROR_STATUS } from '../../../lib/domain/cart/http/shop-route'
import { REASON_ORDER } from '../../../lib/domain/cart/quote/compute-quote'
import { ADDRESS_PART_NAMES } from '../../../lib/domain/cart/quote/types'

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
      'shipTo, billTo': [...ADDRESS_KEYS].sort(), contact: [...CONTACT_KEYS].sort(), 'each of lines': ['productId', 'quantity'],
    },
  )
})

test('the limits are the code\'s', () => {
  const { customerId, productId, name, email, phone, businessId, addressPart, optionId, code } = CART_TEXT_LIMITS
  assert.deepEqual(Object.fromEntries(table('Limits').map(([what, limit]) => [what, Number(limit)])), {
    lines: MAX_CART_LINES, quantity: MAX_LINE_QUANTITY, codes: MAX_CART_CODES, 'one code': code, customerId, productId, 'contact.name': name,
    'contact.email': email, 'contact.phone': phone, 'vatNumber, eori': businessId, 'each address part': addressPart, shippingOptionId: optionId,
  })
})
