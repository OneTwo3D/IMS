import assert from 'node:assert/strict'
import test from 'node:test'

import { quoteHash } from '../../../lib/domain/cart/quote/quote-hash'
import { toExact } from '../../../lib/domain/cart/quote/money'
import { toDecimal } from '../../../lib/domain/math/decimal'
import type { CompleteQuote } from '../../../lib/domain/cart/quote/types'

const quote: CompleteQuote = {
  status: 'complete', engineVersion: 1, currency: 'GBP', pricedAt: '2026-12-24T10:00:00.000Z', fxRateToBase: null, businessIdUnverified: false,
  lines: [{
    productId: 'p1', sku: 'SKU-1', description: 'Part', quantity: 3, unitPrice: '4.99', priceSource: 'base', onSale: false,
    regularUnitPrice: '4.99', ruleDiscount: '1.497', couponDiscount: '0.00', net: '13.473', rulePriceChange: '1.497',
    taxRateId: 't1', taxRate: '0.2', tax: '2.6946', hsCodes: ['848590'], countryOfOrigin: 'GB', weightKg: '0.1', categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], virtual: false,
  }],
  fees: [{ kind: 'duty_fee', label: 'Duty', net: '2.00', taxable: false, taxRateId: null, taxRate: '0', tax: '0.00', components: { duty: '1.00', tax: '0.50', handling: '0.50' } }],
  shipping: { optionId: 'A', label: 'A', courierKey: null, net: '3.95', taxRateId: 't1', taxRate: '0.2', tax: '0.7900' },
  shippingOptions: [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }],
  treatment: null,
  rejectedCodes: [{ index: 0, reason: 'expired' }],
  trace: [{ step: 1, code: 'priced', detail: { productId: 'p1' } }],
  totals: {
    goodsSubtotal: '14.97', ruleDiscountTotal: '1.50', couponDiscountTotal: '0.00', goodsNet: '13.47', shippingNet: '3.95', feesNet: '2.00',
    taxByRate: [{ taxRateId: 't1', rate: '0.2', tax: '3.48' }], taxTotal: '3.48', grandTotal: '22.91',
  },
  credit: { applied: [{ index: 1, amount: '5.00' }], total: '5.00' },
  amountDue: '17.91',
}

const reversedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reversedKeys)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversedKeys(v)]))
}

test('quoteHash ignores the trace and key order', () => {
  const hash = quoteHash(quote)
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(quoteHash({ ...quote, trace: [] }), hash)
  assert.equal(quoteHash(reversedKeys(quote) as CompleteQuote), hash)
})

test('quoteHash of a fixed quote does not move', () => {
  assert.equal(quoteHash(quote), '93d65ced8edaf3fa5b555151f3ff691c37f5a2791833c950f83149d96b9538f3')
  // The hash of the same quote before its lines carried `virtual`: the value above moved with the input, not with the hashing.
  const before = { ...quote, lines: quote.lines.map((line) => Object.fromEntries(Object.entries(line).filter(([key]) => key !== 'virtual'))) }
  assert.equal(quoteHash(before as unknown as CompleteQuote), '5ada9ddd4c76c151dd3dfc1166b24825cbd1efacc4fd83c52b11bbbb7e08cc25')
})

test('quoteHash changes when any amount changes by 0.01', () => {
  const hash = quoteHash(quote)
  // Every decimal string outside the trace: the path to it, so each can be moved on its own.
  const paths: (string | number)[][] = []
  const walk = (value: unknown, path: (string | number)[]) => {
    if (typeof value === 'string' && /^-?\d+\.\d+$/.test(value)) paths.push(path)
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) if (k !== 'trace') walk(v, [...path, k])
  }
  walk(quote, [])
  assert.ok(paths.length >= 25, `non-vacuous (${paths.length} amounts)`)
  for (const path of paths) {
    const changed = structuredClone(quote)
    let node = changed as unknown as Record<string, unknown>
    for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>
    const last = path[path.length - 1]
    node[last] = toExact(toDecimal(node[last] as string).add('0.01'))
    assert.notEqual(quoteHash(changed), hash, path.join('.'))
  }
})
