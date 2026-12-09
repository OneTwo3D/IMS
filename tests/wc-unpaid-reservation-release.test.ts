import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HOLD_STOCK_CACHE_TTL_MS,
  HOLD_STOCK_STALE_MAX_MS,
  isGoneError,
  UNPAID_RELEASE_GRACE_MS,
  WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING,
  judgeUnpaidWcOrder,
  parseHoldStockMinutes,
} from '@/lib/connectors/woocommerce/sync/unpaid-reservation-release'
import { SYSTEM_SWITCH_KEYS } from '@/lib/domain/settings/system-switches'

const setting = (value: unknown) => ({ id: 'woocommerce_hold_stock_minutes', value })

test('the hold period: a positive whole number is minutes; blank, 0 and absent mean the store never holds', () => {
  assert.deepEqual(parseHoldStockMinutes(setting('60')), { kind: 'minutes', minutes: 60 })
  assert.deepEqual(parseHoldStockMinutes(setting(' 45 ')), { kind: 'minutes', minutes: 45 })
  assert.deepEqual(parseHoldStockMinutes(setting(30)), { kind: 'minutes', minutes: 30 })
  for (const none of ['', '  ', '0', 0, '000', null]) assert.deepEqual(parseHoldStockMinutes(setting(none)), { kind: 'none' }, JSON.stringify(none))
})

test('the hold period: anything else is unreadable, never guessed', () => {
  for (const bad of ['abc', '1.5', '-5', '1e3', {}, [], true, '12345678']) assert.deepEqual(parseHoldStockMinutes(setting(bad)), { kind: 'unreadable' }, JSON.stringify(bad))
  assert.deepEqual(parseHoldStockMinutes(null), { kind: 'unreadable' })
  assert.deepEqual(parseHoldStockMinutes([]), { kind: 'unreadable' })
  assert.deepEqual(parseHoldStockMinutes({ id: 'something_else', value: '60' }), { kind: 'unreadable' })
  assert.deepEqual(parseHoldStockMinutes({ id: 'woocommerce_hold_stock_minutes' }), { kind: 'unreadable' })
})

const HOLD = 60
const created = '2026-12-01T10:00:00'
const wcOrder = (over: Record<string, unknown> = {}) => ({ id: 77, status: 'pending', created_via: 'checkout', date_paid_gmt: null, date_created_gmt: created, date_modified_gmt: created, ...over })
const at = (minutesAfterCreated: number) => new Date(Date.parse(`${created}Z`) + minutesAfterCreated * 60_000)

test('the verdict: released only once created/modified + period + grace has passed and the store still shows it pending or failed', () => {
  const graceMin = UNPAID_RELEASE_GRACE_MS / 60_000
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder(), HOLD, at(HOLD + graceMin - 1), '77'), { release: false, reason: 'within-period' })
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder(), HOLD, at(HOLD + graceMin), '77'), { release: true })
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ status: 'failed' }), HOLD, at(HOLD + graceMin + 5), '77'), { release: true })
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ status: 'wc-pending' }), HOLD, at(500), '77'), { release: true }, 'a prefixed slug reads the same')
})

test('the verdict: the clock restarts from the last modification (the store\'s own cancel job measures it)', () => {
  const modified = '2026-12-01T10:50:00'
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ date_modified_gmt: modified }), HOLD, at(HOLD + 20), '77'), { release: false, reason: 'within-period' })
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ date_modified_gmt: modified }), HOLD, at(50 + HOLD + 10), '77'), { release: true })
})

test('the verdict: paid, processing, on-hold and completed orders are never released; cancelled is left to the cancellation path', () => {
  const late = at(100_000)
  for (const status of ['processing', 'on-hold', 'completed', 'refunded', 'custom-status']) {
    assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ status }), HOLD, late, '77'), { release: false, reason: 'not-unpaid' }, status)
  }
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ date_paid_gmt: '2026-12-01T10:05:00' }), HOLD, late, '77'), { release: false, reason: 'not-unpaid' }, 'a paid time on a pending order')
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ status: 'cancelled' }), HOLD, late, '77'), { release: false, reason: 'cancelled' })
})

test('the verdict: an unreadable answer releases nothing', () => {
  const late = at(100_000)
  assert.equal(judgeUnpaidWcOrder(null, HOLD, late, '77').release, false)
  assert.equal(judgeUnpaidWcOrder('x', HOLD, late, '77').release, false)
  assert.equal(judgeUnpaidWcOrder(wcOrder({ id: 78 }), HOLD, late, '77').release, false, 'an answer for another order')
  assert.equal(judgeUnpaidWcOrder(wcOrder({ status: undefined }), HOLD, late, '77').release, false)
  assert.equal(judgeUnpaidWcOrder(wcOrder({ date_created_gmt: 'garbage' }), HOLD, late, '77').release, false)
  assert.equal(judgeUnpaidWcOrder(wcOrder({ date_modified_gmt: null }), HOLD, late, '77').release, false)
})

test('the switch is a registered system switch and the cache refresh is a few hours', () => {
  assert.equal(WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING, 'wc_release_unpaid_pending_reservations_enabled')
  assert.ok(SYSTEM_SWITCH_KEYS.includes(WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING))
  assert.ok(HOLD_STOCK_CACHE_TTL_MS >= 60 * 60_000 && HOLD_STOCK_CACHE_TTL_MS <= 12 * 60 * 60_000)
})

test('the verdict: only checkout orders are released (WooCommerce never cancels admin, REST or pay-for-order orders)', () => {
  const late = at(1000)
  for (const via of ['admin', 'rest-api', 'subscription', undefined, null]) {
    assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ created_via: via }), HOLD, late, '77'), { release: false, reason: 'not-checkout' })
  }
  assert.deepEqual(judgeUnpaidWcOrder(wcOrder({ created_via: 'checkout' }), HOLD, late, '77'), { release: true })
})

test('a gone order is a 404 or 410 from the store, nothing else; the stale cache is capped at a day', () => {
  assert.equal(isGoneError('WC API error: 404 woocommerce_rest_shop_order_invalid_id: Invalid ID.'), true)
  assert.equal(isGoneError('WC API error: 410 woocommerce_rest_shop_order_invalid_id: Gone'), true)
  for (const e of ['WC API error: 404 rest_no_route: No route was found matching the URL and request method.', 'WC API error: 404 No route was found', 'WC API error: 401 nope', 'WC API error: 500 boom', 'WC API error: 4040 x', 'timeout', 'WooCommerce is not configured']) assert.equal(isGoneError(e), false, e)
  assert.equal(HOLD_STOCK_STALE_MAX_MS, 24 * 60 * 60_000)
})
