import assert from 'node:assert/strict'
import test from 'node:test'

import { splitByCost, type BundleSplitUnit } from '@/lib/domain/inventory/cogs-bundle-split'
import { ExactFigure } from '@/lib/domain/math/exact-figure'

const shares = (units: BundleSplitUnit[], amount: string, places = 2) => {
  const result = splitByCost(units, ExactFigure.of(amount), places)
  return units.map((unit) => result.get(unit.key)!.exactString())
}
const unit = (key: string, cost: number | string, qty: number | string = 1): BundleSplitUnit => ({ key, cost, qty })

test('a bundle value is split by share of cost', () => {
  assert.deepEqual(shares([unit('a', 30), unit('b', 10)], '100'), ['75', '25'])
})

test('the shares add up exactly: the pennies left over go to the largest cost, a tie to the first key', () => {
  assert.deepEqual(shares([unit('c', 1), unit('a', 1), unit('b', 1)], '10'), ['3.33', '3.34', '3.33'])
  assert.deepEqual(shares([unit('a', 1), unit('b', 5), unit('c', 1)], '10'), ['1.42', '7.16', '1.42'])
  // A value finer than a penny stays whole: the fraction goes with the remainder.
  assert.deepEqual(shares([unit('a', 1), unit('b', 1)], '0.0133'), ['0.0133', '0'])
  // A negative amount is cut toward zero too, so no share changes sign.
  assert.deepEqual(shares([unit('a', 1), unit('b', 1), unit('c', 1)], '-0.02'), ['-0.02', '0', '0'])
  // A currency with no minor unit.
  assert.deepEqual(shares([unit('a', 1), unit('b', 1), unit('c', 1)], '100', 0), ['34', '33', '33'])
})

test('a component with no cost gets nothing; with no cost anywhere the split is by quantity', () => {
  assert.deepEqual(shares([unit('a', 0, 5), unit('b', 2, 1)], '9.99'), ['0', '9.99'])
  assert.deepEqual(shares([unit('a', 0, 3), unit('b', 0, 1)], '8'), ['6', '2'])
})

test('nothing dispatched, nothing shared', () => {
  assert.equal(splitByCost([], ExactFigure.of('5'), 2).size, 0)
})
