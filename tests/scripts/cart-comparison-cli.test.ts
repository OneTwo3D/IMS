import assert from 'node:assert/strict'
import test from 'node:test'

import { dutyCallsLeft, runCartCompareCli, type CartCompareCliOptions } from '@/scripts/cart-comparison'

const SUMMARY = { compared: 1, matched: 0, passed: 0, failed: 1, skipped: 0, notCompared: 0, errors: 0, errorsBy: { read: 0, catalogue: 0, quote: 0, save: 0 }, gaveUp: 0, outOfRegion: 0, more: false, stopped: null }
const ROW = { salesOrderId: 'so-1', status: 'FAIL', cause: 'unexplained', skipReason: null, marks: ['limited_tax_rates', 'edited_since_order'] }
const NOW = new Date('2026-12-28T09:00:00Z')

async function cli(argv: string[], over: Partial<CartCompareCliOptions> = {}, summary: object = SUMMARY) {
  const out: string[] = []
  const err: string[] = []
  const calls: { options?: unknown; ports: number; saved: number } = { ports: 0, saved: 0 }
  const code = await runCartCompareCli({
    argv, now: NOW,
    stdout: { log: (line: string) => out.push(line) }, stderr: { error: (line: string) => err.push(line) }, disconnect: async () => {},
    under: (run) => run(() => false),
    maintenance: async () => ({ enabled: false }),
    ports: () => { calls.ports++; return { save: async () => { calls.saved++ } } as never },
    run: (async (ports: { save: (row: unknown) => Promise<void> }, options: unknown) => { calls.options = options; await ports.save(ROW); return summary }) as never,
    dutyLeft: async () => ({ left: 22, budget: 25 }),
    maxOrders: async () => 25,
    ...over,
  })
  return { code, out: out.join('\n'), err: err.join('\n'), calls }
}

test('a LIVE run prints the Dutify calls left first, each saved case with its marks, then the summary', async () => {
  const { code, out, calls } = await cli(['--live', '--max', '3'])
  assert.equal(code, 0)
  const lines = out.split('\n')
  assert.match(lines[0]!, /Dutify calls left today: 22 of 25/)
  assert.equal(lines[1], 'so-1 FAIL unexplained marks: limited_tax_rates,edited_since_order')
  assert.match(lines[2]!, /"compared":1/)
  const { lockLost, ...options } = calls.options as { lockLost?: () => boolean }
  assert.deepEqual(options, { kind: 'LIVE', maxOrders: 3, now: NOW, selection: undefined })
  assert.equal(lockLost?.(), false)
  assert.equal(calls.saved, 1)
})

test('an order that is left out says why, and also the cause that was kept', async () => {
  const row = { ...ROW, status: 'SKIPPED', cause: 'price_changed', skipReason: 'unmarked_free_product', marks: [] }
  const { out } = await cli(['--live'], { run: (async (ports: { save: (row: unknown) => Promise<void> }) => { await ports.save(row); return SUMMARY }) as never })
  assert.equal(out.split('\n')[1], 'so-1 SKIPPED unmarked_free_product price_changed')
})

test('a REPLAY takes whole days and regions, and says when orders are left', async () => {
  const { code, out, calls } = await cli(['--replay', '--from', '2026-11-01', '--to', '2026-11-30', '--regions', 'US,EU_PRIVATE'], {}, { ...SUMMARY, more: true })
  assert.equal(code, 0)
  assert.deepEqual({ ...(calls.options as object), lockLost: undefined }, { kind: 'REPLAY', maxOrders: 25, now: NOW, lockLost: undefined, selection: { from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-11-30T23:59:59.999Z'), regions: ['US', 'EU_PRIVATE'] } })
  assert.match(out, /never replayed/)
})

test('it refuses while a switch is off or a run is going, before any port or number is read', async () => {
  for (const skipped of ['switch_off', 'already_running'] as const) {
    let read = 0
    const { code, out, err, calls } = await cli(['--live'], { under: (async () => ({ skipped })) as never, dutyLeft: async () => { read++; return { left: 0, budget: 0 } } })
    assert.deepEqual([code, out, calls.ports, read], [3, '', 0, 0])
    assert.match(err, skipped === 'switch_off' ? /cart_comparison_enabled/ : /already/)
  }
})

test('a stopped run, one with errors and a thrown one exit 5 without the error text', async () => {
  assert.equal((await cli(['--live'], {}, { ...SUMMARY, stopped: 'budget_spent' })).code, 5)
  assert.equal((await cli(['--live'], {}, { ...SUMMARY, errors: 1 })).code, 5)
  const thrown = await cli(['--live'], { run: (async () => { throw new TypeError('Quillfeather at 1 Secretive Lane') }) as never })
  assert.equal(thrown.code, 5)
  assert.ok(!`${thrown.out}${thrown.err}`.includes('Quillfeather'))
})

test('a command line that is not one of the two forms is refused with the usage', async () => {
  const replay = ['--replay', '--from', '2026-11-01', '--to', '2026-11-30']
  for (const argv of [[], ['--live', '--replay'], ['--live', '--from', '2026-11-01'], ['--replay'], ['--replay', '--from', '2026-11-31', '--to', '2026-12-01'],
    ['--replay', '--from', '2026-12-01', '--to', '2026-11-01'], [...replay, '--regions', 'EU'], ['--live', '--max', '0'], ['--live', '--max', '201'], ['--live', '--max'], ['--live', '--other']]) {
    const { code, err, calls } = await cli(argv)
    assert.deepEqual([code, calls.ports], [3, 0], argv.join(' '))
    assert.match(err, /Usage: npm run cart:compare/)
  }
})

test('the Dutify calls left are the stored budget less the calls counted today', async () => {
  const client = (rows: Record<string, string>) => ({ setting: { findUnique: async ({ where }: { where: { key: string } }) => (Object.hasOwn(rows, where.key) ? { value: rows[where.key] } : null) } }) as never
  assert.deepEqual(await dutyCallsLeft(NOW, client({})), { left: 25, budget: 25 })
  assert.deepEqual(await dutyCallsLeft(NOW, client({ cart_duty_daily_call_budget: '10', 'cart_duty_calls:2026-12-28': '4', 'cart_duty_calls:2026-12-27': '9' })), { left: 6, budget: 10 })
  assert.deepEqual(await dutyCallsLeft(NOW, client({ 'cart_duty_calls:2026-12-28': '99' })), { left: 0, budget: 25 })
  assert.deepEqual(await dutyCallsLeft(NOW, client({ cart_duty_daily_call_budget: 'many' })), { left: 0, budget: 0 })
})

test('--regions with no region in it is refused and names the regions, not taken as all of them', async () => {
  for (const regions of ['', ',', ' , ']) {
    const { code, err, calls } = await cli(['--replay', '--from', '2026-11-01', '--to', '2026-11-30', '--regions', regions])
    assert.deepEqual([code, calls.ports], [3, 0], JSON.stringify(regions))
    assert.match(err, /--regions names no region\. Allowed: GB, EU_PRIVATE/)
  }
})

test('an unreadable counter leaves no calls and an empty stored budget is none, as the client counts them', async () => {
  const client = (rows: Record<string, string>) => ({ setting: { findUnique: async ({ where }: { where: { key: string } }) => (Object.hasOwn(rows, where.key) ? { value: rows[where.key] } : null) } }) as never
  assert.deepEqual(await dutyCallsLeft(NOW, client({ 'cart_duty_calls:2026-12-28': 'x' })), { left: 0, budget: 25 })
  assert.deepEqual(await dutyCallsLeft(NOW, client({ cart_duty_daily_call_budget: '' })), { left: 0, budget: 0 })
})

test('it refuses in maintenance mode, as the route does, before any port or number is read', async () => {
  let read = 0
  let locked = 0
  const { code, err, calls } = await cli(['--live'], {
    maintenance: async () => ({ enabled: true }),
    under: (async () => { locked++; return { skipped: 'switch_off' } }) as never,
    dutyLeft: async () => { read++; return { left: 0, budget: 0 } },
  })
  assert.deepEqual([code, calls.ports, read, locked], [3, 0, 0, 0])
  assert.match(err, /maintenance/)
})

test('--order judges named orders again in a LIVE run, and says which of them are not to be judged', async () => {
  const { code, out, calls } = await cli(['--live', '--order', 'WC-1001', '--order', 'so-7'], {}, { ...SUMMARY, notGivenUp: ['so-7'] })
  assert.equal(code, 0)
  const { lockLost, ...options } = calls.options as { lockLost?: () => boolean }
  assert.equal(lockLost?.(), false)
  assert.deepEqual(options, { kind: 'LIVE', maxOrders: 2, now: NOW, selection: undefined, orders: ['WC-1001', 'so-7'] })
  assert.match(out, /so-7 is not an order given up after an error/)
  for (const argv of [['--order', 'WC-1'], ['--live', '--order'], ['--live', '--order', 'WC-1', '--max', '3'], ['--replay', '--from', '2026-11-01', '--to', '2026-11-30', '--order', 'WC-1'],
    ['--live', ...Array.from({ length: 201 }, (_, i) => ['--order', `so-${i}`]).flat()]]) {
    const refused = await cli(argv)
    assert.deepEqual([refused.code, refused.calls.ports], [3, 0], argv.slice(0, 6).join(' '))
  }
})

test('--order says what a given-up order lacks when it cannot be judged again, not that it was never given up', async () => {
  const cannotCompare = [{ id: 'so-8', missing: ['shop_link'] }, { id: 'so-9', missing: ['creation_date'] }, { id: 'so-10', missing: ['shop_link', 'creation_date'] }]
  const { code, out } = await cli(['--live', '--order', 'so-8', '--order', 'so-9', '--order', 'so-10'], {}, { ...SUMMARY, notGivenUp: [], cannotCompare })
  assert.equal(code, 0)
  assert.match(out, /so-8 was given up after an error but cannot be judged again: it has no WooCommerce shop link \(a hand-made link does not count\)$/m)
  assert.match(out, /so-9 was given up after an error but cannot be judged again: it has no creation date$/m)
  assert.match(out, /so-10 was given up after an error but cannot be judged again: it has no WooCommerce shop link \(a hand-made link does not count\) and no creation date$/m)
  assert.doesNotMatch(out, /is not an order given up/)
})
