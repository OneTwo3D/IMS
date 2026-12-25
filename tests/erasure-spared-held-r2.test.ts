import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Spared/held erasure, review round 2 (no network, no database): the row lock of an unchanged email never goes on to the CRM lock, an empty Woo email is unreadable,
 * the per-send shop reads are retried and honour Retry-After up to a cap, the 404 match is anchored to the WooCommerce error prefix, and the pre-version held-back check.
 */

mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/connectors/woocommerce/api', { namedExports: { wcFetch: async () => ({ data: null, error: 'unused' }) } })

type Row = { email: string | null }
function fakeTx(reads: Row[], pending: Array<{ memberIds: string[]; excludedMemberIds: string[]; memberIdentityKeys: unknown }> = []) {
  const calls = { executeRaw: 0, queryRaw: 0 }
  let i = 0
  const tx = {
    customer: { findUnique: async () => reads[Math.min(i++, reads.length - 1)] ?? null },
    customerClusterErasure: { findMany: async () => pending },
    $queryRaw: async () => { calls.queryRaw += 1; return [] },
    $executeRaw: async () => { calls.executeRaw += 1; return 0 },
  }
  return { tx: tx as never, calls }
}

test('emailChangeRefusedByOpenErasure: an unchanged email whose row changed under the lock is a conflict, and the CRM lock is never requested after the row lock', async () => {
  const { emailChangeRefusedByOpenErasure } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { tx, calls } = fakeTx([{ email: 'old@x.test' }, { email: 'new@x.test' }])
  assert.equal(await emailChangeRefusedByOpenErasure(tx, 'c1', 'OLD@x.test'), 'changed')
  assert.equal(calls.queryRaw, 1, 'the row was locked')
  assert.equal(calls.executeRaw, 0, 'the CRM lock (an exclusive advisory lock) was NOT taken while the row lock is held')
})

test('emailChangeRefusedByOpenErasure: unchanged stays false without the CRM lock; a real change takes the CRM lock FIRST and is refused for an open member', async () => {
  const { emailChangeRefusedByOpenErasure } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const same = fakeTx([{ email: 'a@x.test' }, { email: 'a@x.test' }])
  assert.equal(await emailChangeRefusedByOpenErasure(same.tx, 'c1', 'a@x.test'), false)
  assert.equal(same.calls.executeRaw, 0)
  const change = fakeTx([{ email: 'a@x.test' }], [{ memberIds: ['c1'], excludedMemberIds: [], memberIdentityKeys: {} }])
  assert.equal(await emailChangeRefusedByOpenErasure(change.tx, 'c1', 'b@x.test'), 'refused')
  assert.equal(change.calls.executeRaw, 1)
  assert.equal(change.calls.queryRaw, 0, 'no row lock on the change path')
  const other = fakeTx([{ email: 'a@x.test' }], [{ memberIds: ['zzz'], excludedMemberIds: [], memberIdentityKeys: {} }])
  assert.equal(await emailChangeRefusedByOpenErasure(other.tx, 'c1', 'b@x.test'), false)
})

test('wooAccountEmails: a blank, null or missing account email is always refused, never replaced by the billing email', async () => {
  const { wooAccountEmails, emailHash } = await import('@/lib/domain/erasure/spared-identity')
  const run = (data: unknown) => wooAccountEmails(new Map([['5', 'rec']]), new Map(), async () => ({ data }))
  // a blank, null or missing email is ALWAYS refused, whatever the billing email says
  for (const data of [{ email: '', billing: { email: 'person@x.test' } }, { email: '  ', billing: { email: 'person@x.test' } }, { email: null, billing: { email: 'person@x.test' } }]) {
    const r = await run(data)
    assert.equal(r.ok, false)
    assert.equal(!r.ok && r.reason, 'no-identity', JSON.stringify(data))
  }
  const missing = await run({ billing: { email: 'person@x.test' } })
  assert.equal(!missing.ok && missing.reason, 'unreadable')
  // the mixed case: one account shows a real email, another is blanked with a billing address set. No proof from the first excuses the second.
  const mixed = await wooAccountEmails(new Map([['6', 'rec'], ['42', 'rec']]), new Map(), async (path) => ({ data: path.endsWith('/6') ? { email: 'real@x.test' } : { email: '', billing: { email: 'x-billing@x.test' } } }))
  assert.equal(!mixed.ok && mixed.reason, 'no-identity')
  assert.equal(!mixed.ok && mixed.recordId, 'rec')
  void emailHash
  // neither email: nobody can say whose account it is, so the send is refused with its own reason (never "holds nothing")
  for (const data of [{ email: '', billing: { email: '' } }, { email: '' }, { email: '', billing: {} }, { email: ' ', billing: null }]) {
    const r = await run(data)
    assert.equal(r.ok, false)
    assert.equal(!r.ok && r.reason, 'no-identity')
    assert.equal(!r.ok && r.recordId, 'rec')
  }
  const real = await run({ email: 'a@x.test', billing: { email: '' } })
  assert.equal(real.ok && real.emails.size, 1)
  const wrong = await run({ id: 5 })
  assert.equal(!wrong.ok && wrong.reason, 'unreadable')
})

test('isWooCustomerGone is anchored to the exact WooCommerce error prefix', async () => {
  const { isWooCustomerGone } = await import('@/lib/domain/erasure/spared-identity')
  assert.equal(isWooCustomerGone('WC API error: 404 woocommerce_rest_invalid_id: Invalid ID.'), true)
  assert.equal(isWooCustomerGone('WC API error: 404 rest_no_route: nope'), false)
  assert.equal(isWooCustomerGone('WC API error: 404 <html>cached woocommerce_rest_invalid_id page</html>'), false)
  assert.equal(isWooCustomerGone('WC API error: 502 woocommerce_rest_invalid_id: x'), false)
  assert.equal(isWooCustomerGone('proxy said: WC API error: 404 woocommerce_rest_invalid_id: x'), false)
})

test('wooAccountEmails retries a 429, a 5xx and a thrown error, honours Retry-After up to the cap, and never retries a definite 4xx', async () => {
  const { wooAccountEmails, wooReadRetry } = await import('@/lib/domain/erasure/spared-identity')
  const waits: number[] = []
  const original = { ...wooReadRetry }
  wooReadRetry.sleep = async (ms: number) => { waits.push(ms) }
  try {
    const ids = () => new Map([['9', 'rec']])
    const script = (replies: Array<{ data?: unknown; error?: string; retryAfterMs?: number } | 'throw'>) => {
      let n = 0
      return { read: async () => { const r = replies[Math.min(n++, replies.length - 1)]!; if (r === 'throw') throw new Error('timeout'); return { data: r.data ?? null, error: r.error, retryAfterMs: r.retryAfterMs } }, count: () => n }
    }
    const ok = { data: { email: 'a@x.test' } }
    // 429 with Retry-After, then success: waited exactly what the shop said
    let s = script([{ error: 'WC API error: 429 too many', retryAfterMs: 3000 }, ok])
    assert.equal((await wooAccountEmails(ids(), new Map(), s.read)).ok, true)
    assert.deepEqual(waits.splice(0), [3000])
    // 500 then a thrown timeout then success: backs off 500 ms, 1000 ms
    s = script([{ error: 'WC API error: 500 boom' }, 'throw', ok])
    assert.equal((await wooAccountEmails(ids(), new Map(), s.read)).ok, true)
    assert.deepEqual(waits.splice(0), [500, 1000])
    // three failures in a row: refused after exactly 3 reads
    s = script([{ error: 'WC API error: 503 down' }])
    const down = await wooAccountEmails(ids(), new Map(), s.read)
    assert.deepEqual(down, { ok: false, reason: 'unavailable', recordId: 'rec', attempts: 3 })
    assert.equal(s.count(), 3)
    waits.length = 0
    // a Retry-After beyond the cap ends the retries (never retried early)
    s = script([{ error: 'WC API error: 429 slow', retryAfterMs: 60_000 }, ok])
    assert.equal((await wooAccountEmails(ids(), new Map(), s.read)).ok, false)
    assert.equal(s.count(), 1)
    assert.deepEqual(waits, [])
    // a definite 401, a 403 and a non-gone 404 are not retried
    for (const error of ['WC API error: 401 woocommerce_rest_cannot_view: no', 'WC API error: 403 forbidden', 'WC API error: 404 rest_no_route: x']) {
      s = script([{ error }, ok])
      const refused = await wooAccountEmails(ids(), new Map(), s.read)
      assert.equal(!refused.ok && refused.reason, 'refused')
      assert.equal(!refused.ok && refused.attempts, 1)
      assert.equal(s.count(), 1, error)
    }
    // the gone answer is final too
    s = script([{ error: 'WC API error: 404 woocommerce_rest_invalid_id: Invalid ID.' }, ok])
    assert.equal((await wooAccountEmails(ids(), new Map(), s.read)).ok, true)
    assert.equal(s.count(), 1)
  } finally {
    Object.assign(wooReadRetry, original)
  }
})

test('erasureInFlight: members, spared and held-back records of a PENDING request count; nothing else does', async () => {
  const { erasureInFlight } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const tx = (counted: number, keys: unknown[]) => ({ customerClusterErasure: { count: async () => counted, findMany: async () => keys.map((k) => ({ memberIdentityKeys: k })) } }) as never
  assert.equal(await erasureInFlight(tx(1, []), ['a', '']), true)
  assert.equal(await erasureInFlight(tx(0, [{ 'heldEmail:h1': 'x' }]), ['h1', '']), true)
  assert.equal(await erasureInFlight(tx(0, [{ 'heldEmail:h1': 'x' }]), ['other']), false)
  assert.equal(await erasureInFlight(tx(1, []), ['', '']), false, 'no customer on either side: nothing to protect')
})

test('findPreversionHeldRequests: counts only PENDING requests whose held-back rows lack a heldEmail key; ids and counts only', async () => {
  const { findPreversionHeldRequests } = await import('@/lib/domain/erasure/preversion-held-check')
  const requests = [
    { id: 'r-old', memberIdentityKeys: { 'sparedEmail:s': 'h' } },
    { id: 'r-new', memberIdentityKeys: { 'heldEmail:h2': 'hash' } },
    { id: 'r-none', memberIdentityKeys: {} },
    { id: 'r-mixed', memberIdentityKeys: { 'heldEmail:h4': '' } },
  ]
  const rows: Record<string, string[]> = { 'r-old': ['h1', 'h1'], 'r-new': ['h2'], 'r-none': [], 'r-mixed': ['h4', 'h5'] }
  const client = {
    customerClusterErasure: { findMany: async () => requests },
    activityLog: { findMany: async (a: { where: { metadata: { equals: string } } }) => (rows[a.where.metadata.equals] ?? []).map((entityId) => ({ entityId })) },
  } as never
  const report = await findPreversionHeldRequests(client)
  assert.deepEqual(report, { pending: 4, flagged: [{ requestId: 'r-old', heldWithoutKey: 1 }, { requestId: 'r-mixed', heldWithoutKey: 1 }] })
})

test('wooAccountEmails: a thrown timeout is retried once at most, and the whole read stops at the total time budget', async () => {
  const { wooAccountEmails, wooReadRetry } = await import('@/lib/domain/erasure/spared-identity')
  const original = { ...wooReadRetry }
  const waits: number[] = []
  wooReadRetry.sleep = async (ms: number) => { waits.push(ms) }
  try {
    const ids = () => new Map([['9', 'rec']])
    // a hanging shop: every try throws. The old policy tried 3 times (3 x the 120 s request timeout); now 2 tries, then the refusal.
    let tries = 0
    const hang = await wooAccountEmails(ids(), new Map(), async () => { tries += 1; throw new Error('The operation was aborted due to timeout') })
    assert.equal(tries, 2)
    assert.deepEqual(hang, { ok: false, reason: 'unavailable', recordId: 'rec', attempts: 2 })
    // every try is given a signal no longer than the per-try cap
    const signals: Array<AbortSignal | undefined> = []
    await wooAccountEmails(ids(), new Map(), async (_path, signal) => { signals.push(signal); return { data: null, error: 'WC API error: 503 down' } })
    assert.equal(signals.length, 3)
    assert.ok(signals.every((x) => x instanceof AbortSignal))
    // a clock that runs out: after the budget no further retry starts, whatever the attempts left
    let clock = 0
    wooReadRetry.now = () => clock
    tries = 0
    const slow = await wooAccountEmails(ids(), new Map(), async () => { tries += 1; clock += 31_000; return { data: null, error: 'WC API error: 503 down' } })
    assert.equal(tries, 1, 'the first try used the whole budget')
    assert.equal(!slow.ok && slow.reason, 'unavailable')
    // a wait that would cross the budget is not taken
    clock = 0
    waits.length = 0
    tries = 0
    await wooAccountEmails(ids(), new Map(), async () => { tries += 1; clock += 12_000; return { data: null, error: 'WC API error: 429 slow', retryAfterMs: 9_000 } })
    assert.deepEqual([tries, waits], [2, [9000]], 'try 2 ends at 24 s; the next 9 s wait would pass 30 s')
  } finally {
    Object.assign(wooReadRetry, original)
  }
})

test('wooAccountEmails: the 30 s budget is ONE clock for the whole pass over the accounts, not one per account', async () => {
  const { wooAccountEmails, wooReadRetry } = await import('@/lib/domain/erasure/spared-identity')
  const original = { ...wooReadRetry }
  wooReadRetry.sleep = async () => {}
  try {
    let clock = 0
    wooReadRetry.now = () => clock
    let reads = 0
    // every account answers, but takes 12 s: the third read starts after 24 s, gets 6 s, and the pass ends over budget
    const r = await wooAccountEmails(new Map([['1', 'a'], ['2', 'b'], ['3', 'c'], ['4', 'd']]), new Map(), async (_p, signal) => {
      reads += 1
      assert.ok(signal instanceof AbortSignal)
      clock += 12_000
      return clock > 30_000 ? { data: null, error: 'WC API error: 503 late' } : { data: { email: `x${reads}@x.test` } }
    })
    assert.equal(r.ok, false, 'the pass stopped once the shared budget was spent')
    assert.equal(!r.ok && r.reason, 'budget', 'running out because of the number of accounts is not an outage')
    assert.equal(reads, 3, 'the fourth account was never read')
    // a healthy shop (1 s a read) with more accounts than fit in the budget: refused as "too many", never as "unavailable"
    clock = 0
    reads = 0
    const many = new Map<string, string>(Array.from({ length: 40 }, (_, i) => [String(i + 1), 'rec'] as [string, string]))
    const big = await wooAccountEmails(many, new Map(), async () => { reads += 1; clock += 1_000; return { data: { email: `a${reads}@x.test` } } })
    assert.equal(!big.ok && big.reason, 'budget')
    assert.ok(reads <= 31, 'stopped at the budget')
  } finally {
    Object.assign(wooReadRetry, original)
  }
})

test('wooAccountEmails: a shop that answers one read and then hangs past the clock is an outage (unavailable), not "too many accounts"', async () => {
  const { wooAccountEmails, wooReadRetry } = await import('@/lib/domain/erasure/spared-identity')
  const original = { ...wooReadRetry }
  wooReadRetry.sleep = async () => {}
  try {
    let clock = 0
    wooReadRetry.now = () => clock
    let reads = 0
    // account 1 answers in 1 s; account 2 starts with 29 s left (a full try), hangs for 15 s, is retried, hangs again and the clock is past 30 s
    const r = await wooAccountEmails(new Map([['1', 'a'], ['2', 'b']]), new Map(), async () => {
      reads += 1
      if (reads === 1) { clock += 1_000; return { data: { email: 'a@x.test' } } }
      clock += 15_000
      throw new Error('The operation was aborted due to timeout')
    })
    assert.equal(r.ok, false)
    assert.equal(!r.ok && r.reason, 'unavailable', 'a hang after a good read is an outage a retry can cure')
  } finally {
    Object.assign(wooReadRetry, original)
  }
})
