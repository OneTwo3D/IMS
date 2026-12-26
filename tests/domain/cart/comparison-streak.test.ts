import assert from 'node:assert/strict'
import test from 'node:test'

import { faultStreak, type OrderEvent } from '@/lib/domain/cart/comparison/streak'

/** The answers to the events in order, each with whether the batch still holds an order. */
const answers = (events: OrderEvent[], left = true) => {
  const streak = faultStreak()
  return events.map((event) => streak.after(event, left))
}

test('three faults ask for a probe; a probe that is a fault stops the run by the last kind', () => {
  assert.deepEqual(answers(['shop', 'shop', 'shop', 'shop']), ['go', 'go', 'probe', 'shop'])
  assert.deepEqual(answers(['shop', 'errors', 'provider', 'errors']), ['go', 'go', 'probe', 'errors'])
  assert.deepEqual(answers(['shop', 'shop', 'provider'], false), ['go', 'go', 'provider'])
})

test('a compared order ends any streak, a skipped one a streak of shop reads only, and a neutral one none', () => {
  assert.deepEqual(answers(['provider', 'errors', 'compared', 'shop', 'shop']), ['go', 'go', 'go', 'go', 'go'])
  assert.deepEqual(answers(['shop', 'shop', 'skipped', 'shop', 'shop']), ['go', 'go', 'go', 'go', 'go'])
  assert.deepEqual(answers(['shop', 'provider', 'skipped', 'shop']), ['go', 'go', 'go', 'probe'])
  assert.deepEqual(answers(['shop', 'shop', 'neutral', 'shop']), ['go', 'go', 'go', 'probe'])
  // A streak that ended leaves nothing behind: the next one is of shop reads again.
  assert.deepEqual(answers(['provider', 'compared', 'shop', 'shop', 'skipped', 'shop']), ['go', 'go', 'go', 'go', 'go', 'go'])
})

test('a probe that neither ends the streak nor adds to it is followed by another', () => {
  assert.deepEqual(answers(['provider', 'provider', 'provider', 'neutral', 'skipped', 'neutral', 'neutral']), ['go', 'go', 'probe', 'probe', 'probe', 'provider', 'provider'])
})

test('only a probe that did not end the streak counts towards the three of a run', () => {
  const ended: OrderEvent[] = ['shop', 'shop', 'shop', 'compared']
  assert.deepEqual(answers([...ended, ...ended, ...ended, ...ended, ...ended]).filter((answer) => answer !== 'go' && answer !== 'probe'), [])
  // Two that answered nothing, then one that ends the streak: one is left.
  const three: OrderEvent[] = ['shop', 'shop', 'shop']
  assert.deepEqual(answers([...three, 'neutral', 'neutral', 'compared', ...three, 'neutral', ...three]).slice(5), ['go', 'go', 'go', 'probe', 'shop', 'shop', 'shop', 'shop'])
})

test('an early skip ends a streak of failed order reads only', () => {
  assert.deepEqual(answers(['shop', 'shop', 'early', 'shop', 'shop']), ['go', 'go', 'go', 'go', 'go'])
  assert.deepEqual(answers(['shop_data', 'shop_data', 'early', 'shop_data']), ['go', 'go', 'go', 'probe'])
  assert.deepEqual(answers(['shop', 'shop_data', 'early', 'shop', 'shop']), ['go', 'go', 'go', 'probe', 'shop'])
  assert.deepEqual(answers(['shop_data', 'shop_data', 'skipped', 'shop_data']), ['go', 'go', 'go', 'go'])
  assert.deepEqual(answers(['shop_data', 'shop_data', 'shop_data', 'shop_data']), ['go', 'go', 'probe', 'shop'])
  // What a streak held is gone with it.
  assert.deepEqual(answers(['shop_data', 'compared', 'shop', 'shop', 'early', 'shop']), ['go', 'go', 'go', 'go', 'go', 'go'])
})
