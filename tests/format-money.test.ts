import test from 'node:test'
import assert from 'node:assert/strict'
import { formatCompactMoney, formatCompactMoneyCode, formatMoney, formatMoneyCode, formatMoneyCodeExact, formatMoneyDecimalString, formatMoneyDocument } from '@/lib/utils'
import { placeSymbol, symbolPosition } from '@/lib/money-symbol'

test('the shared rule: the symbol goes where its currency puts it', () => {
  // symbol, stored position, expected
  const table: Array<[string, 'PREFIX' | 'POSTFIX' | undefined, string]> = [
    ['£', undefined, '£1'],
    ['$', 'POSTFIX', '$1'],
    ['C$', undefined, 'C$1'],
    ['¥', 'PREFIX', '¥1'],
    // Every stored row says PREFIX: the known symbols do not take its word.
    ['€', 'POSTFIX', '€1'],
    ['kr', 'PREFIX', '1\u00a0kr'],
    ['zł', undefined, '1\u00a0zł'],
    ['Kč', undefined, '1\u00a0Kč'],
    ['Ft', undefined, '1\u00a0Ft'],
    ['лв', undefined, '1\u00a0лв'],
    ['kn', undefined, '1\u00a0kn'],
    // Unknown symbols: the stored position, else in front.
    ['CHF', undefined, 'CHF1'],
    ['lei', 'POSTFIX', '1\u00a0lei'],
  ]
  for (const [symbol, stored, expected] of table) {
    assert.equal(placeSymbol('1', symbol, stored), expected, symbol)
    assert.equal(symbolPosition(symbol, stored), expected.startsWith('1') ? 'POSTFIX' : 'PREFIX', symbol)
  }
})

test('every money formatter puts the sign first, then the euro or pound, and the krona behind', () => {
  assert.equal(formatMoney(-1190, '€', 'PREFIX'), '-€1,190.00')
  assert.equal(formatMoneyDocument(-1190, '€', 'PREFIX'), '-€1,190.00')
  assert.equal(formatMoneyDecimalString('-1190.00', '€', 'PREFIX'), '-€1190.00')
  assert.equal(formatMoneyCode(-1190, 'EUR'), '-€1,190.00')
  assert.equal(formatMoneyCode(-1190, 'SEK'), '-1,190.00\u00a0kr')
  assert.equal(formatMoneyCode(-1190, 'GBP'), '-£1,190.00')
  assert.equal(formatMoneyCodeExact('90071992547409.99', 'EUR', { fractionDigits: 2 }), '€90,071,992,547,409.99')
  assert.equal(formatMoneyCodeExact('90071992547409.99', 'GBP', { fractionDigits: 2 }), '£90,071,992,547,409.99')
  assert.equal(formatCompactMoneyCode(-1200, 'EUR'), '-€1.2k')
  assert.equal(formatCompactMoneyCode(1200, 'GBP'), '£1.2k')
  assert.equal(formatCompactMoney(-1200, '€', 'PREFIX'), '-€1.2K')
  assert.equal(formatCompactMoney(2_500_000, '€'), '€2.5M')
  assert.equal(formatCompactMoney(5, '€'), '€5.00')
  assert.equal(formatCompactMoney(-1200, '£'), '-£1.2K')
})

test('formatMoney groups thousands and places the symbol', () => {
  assert.equal(formatMoney(12345.67, '£'), '£12,345.67')
  assert.equal(formatMoney(23.99, '€', 'POSTFIX'), '€23.99')
  assert.equal(formatMoney(1234567.5, '$'), '$1,234,567.50')
})

test('formatMoney: zero, negatives, large values', () => {
  assert.equal(formatMoney(0, '£'), '£0.00')
  assert.equal(formatMoney(-0.001, '£'), '£0.00')
  assert.equal(formatMoney(-5, '£'), '-£5.00')
  assert.equal(formatMoney(-12345.678, '£'), '-£12,345.68')
  assert.equal(formatMoney(9_007_199_254_740, '£'), '£9,007,199,254,740.00')
})

test('formatMoney: digits override per currency (JPY 0, KWD 3)', () => {
  assert.equal(formatMoney(1234.4, '¥', undefined, 0), '¥1,234')
  assert.equal(formatMoney(1234.5678, 'KD', undefined, 3), 'KD1,234.568')
})

test('formatMoney: null, undefined and non-finite show an em dash', () => {
  assert.equal(formatMoney(null, '£'), '—')
  assert.equal(formatMoney(undefined, '£'), '—')
  assert.equal(formatMoney(Number.NaN, '£'), '—')
})

test('formatMoney agrees with formatMoneyCode for the same figure', () => {
  const cases: Array<[number, string, string]> = [
    [12345.67, '£', 'GBP'],
    [23.99, '€', 'EUR'],
    [-5, '$', 'USD'],
    [0, '£', 'GBP'],
    [1234567.89, '€', 'EUR'],
  ]
  for (const [n, sym, code] of cases) assert.equal(formatMoney(n, sym), formatMoneyCode(n, code))
  assert.equal(formatMoney(1234.4, '¥', undefined, 0), formatMoneyCode(1234.4, 'JPY'))
  assert.equal(formatMoney(1234.5678, 'KWD', undefined, 3).replace('KWD', ''), formatMoneyCode(1234.5678, 'KWD').replace(/KWD\s?/, ''))
})

test('formatMoneyDocument groups thousands like the screens, and never the decimals', () => {
  assert.equal(formatMoneyDocument(12345.67, '£', 'PREFIX'), '£12,345.67')
  assert.equal(formatMoneyDocument(23.99, '€', 'POSTFIX'), '€23.99')
  assert.equal(formatMoneyDocument(-5, '£'), '-£5.00')
  assert.equal(formatMoneyDocument(1234, '¥', 'PREFIX', 0), '¥1,234')
  assert.equal(formatMoneyDocument(1234567.5, 'KD', undefined, 4), 'KD1,234,567.5000')
})
