import assert from 'node:assert/strict'
import test from 'node:test'
import {
  misBookingPartners,
  planStockAlerts,
  renderStockAlert,
  STOCK_ALERT_TIMING_GRACE_MS,
  type StockAlertState,
  type StockDifference,
} from '../lib/connectors/mintsoft/sync/stock-alerts.ts'

const T0 = new Date('2026-01-10T10:00:00Z')
const diff = (sku: string, imsQty: number | null, wmsQty: number, timing: string | null = null): StockDifference => (
  { productId: imsQty == null ? null : `p-${sku}`, sku, name: `name ${sku}`, imsQty, wmsQty, timing }
)

/** Drives the planner the way the persistence layer does: due rows are marked alerted. */
function harness(thresholds: unknown = null) {
  let states: StockAlertState[] = []
  let hour = 0
  return (differences: StockDifference[], unevaluated: string[] = []) => {
    const now = new Date(T0.getTime() + hour++ * 3_600_000)
    const plan = planStockAlerts({ states, differences, unevaluatedSkus: new Set(unevaluated), thresholds, now })
    const due = new Set(plan.due.map((alert) => alert.subjectKey))
    const kept = states.filter((state) => !plan.removeKeys.includes(state.subjectKey) && !plan.next.some((n) => n.subjectKey === state.subjectKey))
    states = [...kept, ...plan.next.map((state) => (due.has(state.subjectKey) ? { ...state, alertedDelta: state.delta, alertedAt: now } : state))]
    return plan.due.map((alert) => `${alert.sku}:${alert.delta}`)
  }
}

test('alerted on the second consecutive run, not repeated, repeated when it grows, not when it shrinks', () => {
  const run = harness()
  assert.deepEqual(run([diff('A', 10, 0)]), [], 'first sighting may be timing')
  assert.deepEqual(run([diff('A', 10, 0)]), ['A:-10'])
  assert.deepEqual(run([diff('A', 10, 0)]), [], 'unchanged')
  assert.deepEqual(run([diff('A', 12, 0)]), ['A:-12'], 'grown')
  assert.deepEqual(run([diff('A', 5, 0)]), [], 'shrunk')
  assert.deepEqual(run([diff('A', 12, 0)]), [], 'back to what was already alerted')
})

test('a difference that does not persist is never alerted', () => {
  const run = harness()
  assert.deepEqual(run([diff('A', 10, 9)]), [])
  assert.deepEqual(run([]), [])
  assert.deepEqual(run([diff('A', 10, 9)]), [], 'counting starts again')
})

test('resolved then returned is a new difference; a failed line keeps the state', () => {
  const run = harness()
  run([diff('A', 10, 9)])
  assert.deepEqual(run([diff('A', 10, 9)]), ['A:-1'])
  assert.deepEqual(run([], ['A']), [], 'not evaluated: kept')
  assert.deepEqual(run([diff('A', 10, 9)]), [], 'still the alerted one')
  run([])
  assert.deepEqual(run([diff('A', 10, 9)]), [])
  assert.deepEqual(run([diff('A', 10, 9)]), ['A:-1'])
})

test('a change of direction starts again', () => {
  const run = harness()
  run([diff('A', 10, 9)])
  run([diff('A', 10, 9)])
  assert.deepEqual(run([diff('A', 10, 11)]), [])
  assert.deepEqual(run([diff('A', 10, 11)]), ['A:1'])
})

test('thresholds, when set, limit the alert; breaker limits alone do not', () => {
  const limited = harness({ absoluteDelta: 5, percentDelta: null })
  limited([diff('A', 100, 99), diff('B', 100, 90)])
  assert.deepEqual(limited([diff('A', 100, 99), diff('B', 100, 90)]), ['B:-10'])
  const breakerOnly = harness({ alignDownMaxSkus: 3 })
  breakerOnly([diff('A', 100, 99)])
  assert.deepEqual(breakerOnly([diff('A', 100, 99)]), ['A:-1'])
})

test('a difference explained by timing is held for a day, then alerted', () => {
  const run = harness()
  const hours = STOCK_ALERT_TIMING_GRACE_MS / 3_600_000
  const d = [diff('A', 10, 8, 'Open ASN still pending')]
  for (let i = 0; i < hours; i++) assert.deepEqual(run(d), [], `hour ${i}`)
  assert.deepEqual(run(d), ['A:-2'])
})

test('unknown SKU counts as over; equal and opposite differences are offered as a possible mis-booking', () => {
  const differences = [diff('78365125146', 10, 0), diff('7558524756', 0, 10), diff('OTHER', 3, 1), diff('NEW', null, 4)]
  const plan = planStockAlerts({ states: [], differences, unevaluatedSkus: new Set(), thresholds: null, now: T0 })
  const second = planStockAlerts({ states: plan.next, differences, unevaluatedSkus: new Set(), thresholds: null, now: new Date(T0.getTime() + 3_600_000) })
  const byKey = new Map(second.due.map((alert) => [alert.sku, alert]))
  assert.equal(byKey.get('NEW')?.delta, 4)
  assert.deepEqual(misBookingPartners(byKey.get('78365125146')!, differences), ['7558524756'])
  assert.deepEqual(misBookingPartners(byKey.get('OTHER')!, differences), [])
  const rendered = renderStockAlert('MIL1', [{ ...byKey.get('78365125146')!, orders: [{ orderNumber: 'SO-1', qty: 2 }], partners: ['7558524756'] }])
  assert.match(rendered.message, /78365125146 name 78365125146: IMS 10, Mintsoft 0, difference -10, first seen .*open orders: SO-1 x2\./)
  assert.match(rendered.message, /Possible mis-booking: 78365125146 is short by 10 and 7558524756 is over by the same quantity\./)
  assert.match(rendered.html, /SO-1 x2/)
})

/** Every SKU with its partners, all differences due. */
function hints(differences: StockDifference[], parents: ReadonlyArray<[string, string]> = []) {
  const first = planStockAlerts({ states: [], differences, unevaluatedSkus: new Set(), thresholds: null, now: T0 })
  const { due } = planStockAlerts({ states: first.next, differences, unevaluatedSkus: new Set(), thresholds: null, now: new Date(T0.getTime() + 3_600_000) })
  const parentIds = new Map(parents.map(([sku, parent]) => [`p-${sku}`, parent]))
  return Object.fromEntries(due.map((alert) => [alert.sku, misBookingPartners(alert, differences, parentIds)]))
}

test('no mis-booking hint when several SKUs match the quantity', () => {
  assert.deepEqual(hints([diff('A', 1, 0), diff('B', 0, 1), diff('C', 0, 1)]), { A: [], B: [], C: [] }, 'one short, two over')
  assert.deepEqual(hints([diff('A', 1, 0), diff('B', 1, 0), diff('C', 0, 1)]), { A: [], B: [], C: [] }, 'two short, one over')
  assert.deepEqual(hints([diff('A', 8, 0), diff('B', 0, 8), diff('C', 1, 0)]), { A: ['B'], B: ['A'], C: [] }, 'the only pair of its size')
})

test('variants of one product are offered even when other SKUs match the quantity', () => {
  const differences = [diff('A', 1, 0), diff('A-01', 0, 1), diff('C', 0, 1), diff('D', 1, 0)]
  assert.deepEqual(hints(differences, [['A', 'parent'], ['A-01', 'parent'], ['C', 'other']]), { A: ['A-01'], 'A-01': ['A'], C: [], D: [] })
})

test('the only pair is judged over all differences, not only those due', () => {
  const differences = [diff('A', 1, 0), diff('B', 0, 1), diff('C', 0, 1)]
  const alert = { ...differences[0], subjectKey: 'p-A', delta: -1, firstSeenAt: T0, previouslyAlertedDelta: null }
  assert.deepEqual(misBookingPartners(alert, differences), [])
})

test('lines are ordered by size of difference, largest first, then SKU', () => {
  const run = harness()
  const differences = [diff('B', 0, 1), diff('C', 9, 0), diff('A', 1, 0), diff('D', 0, 30)]
  run(differences)
  assert.deepEqual(run(differences), ['D:30', 'C:-9', 'A:-1', 'B:1'])
})

test('product names are escaped in the email', () => {
  const rendered = renderStockAlert('MIL1', [{ ...diff('A', 1, 0), name: '<b>x</b>', subjectKey: 'p-A', delta: -1, firstSeenAt: T0, previouslyAlertedDelta: null, orders: [], partners: [] }])
  assert.doesNotMatch(rendered.html, /<b>x/)
})
