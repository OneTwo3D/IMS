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

test('wooAccountEmails: an empty email is unreadable unless the billing email is empty or absent too', async () => {
  const { wooAccountEmails } = await import('@/lib/domain/erasure/spared-identity')
  const run = (data: unknown) => wooAccountEmails(new Map([['5', 'rec']]), new Map(), async () => ({ data }))
  assert.deepEqual(await run({ email: '', billing: { email: 'person@x.test' } }), { ok: false })
  assert.deepEqual(await run({ email: '  ', billing: { email: 'person@x.test' } }), { ok: false })
  const emptyBoth = await run({ email: '', billing: { email: '' } })
  assert.equal(emptyBoth.ok, true)
  const absent = await run({ email: '' })
  assert.equal(absent.ok, true)
  const real = await run({ email: 'a@x.test', billing: { email: '' } })
  assert.equal(real.ok && real.emails.size, 1)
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
    assert.deepEqual(await wooAccountEmails(ids(), new Map(), s.read), { ok: false })
    assert.equal(s.count(), 3)
    waits.length = 0
    // a Retry-After beyond the cap ends the retries (never retried early)
    s = script([{ error: 'WC API error: 429 slow', retryAfterMs: 60_000 }, ok])
    assert.deepEqual(await wooAccountEmails(ids(), new Map(), s.read), { ok: false })
    assert.equal(s.count(), 1)
    assert.deepEqual(waits, [])
    // a definite 401, a 403 and a non-gone 404 are not retried
    for (const error of ['WC API error: 401 woocommerce_rest_cannot_view: no', 'WC API error: 403 forbidden', 'WC API error: 404 rest_no_route: x']) {
      s = script([{ error }, ok])
      assert.deepEqual(await wooAccountEmails(ids(), new Map(), s.read), { ok: false })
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
