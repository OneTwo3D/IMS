import test from 'node:test'
import assert from 'node:assert/strict'
import { formatMoney, formatMoneyCode, formatMoneyDocument } from '@/lib/utils'

test('formatMoney groups thousands and puts the symbol first', () => {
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

test('formatMoneyDocument keeps the issued-document style byte for byte', () => {
  assert.equal(formatMoneyDocument(12345.67, '£', 'PREFIX'), '£12345.67')
  assert.equal(formatMoneyDocument(23.99, '€', 'POSTFIX'), '23.99€')
  assert.equal(formatMoneyDocument(-5, '£'), '-£5.00')
  assert.equal(formatMoneyDocument(1234, '¥', 'PREFIX', 0), '¥1234')
})
