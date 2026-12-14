import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SHADOW_PRUNE_BATCH_SIZE,
  SHADOW_PRUNE_MAX_BATCHES,
  pruneOutboundShadowWrites,
  shadowHoldOffInstant,
  shadowPruneCutoffs,
} from '@/lib/domain/outbound-shadow/retention'

// Owner-approved policy: shadow rows are kept for the whole held-off phase and 6 months after the switch to live writes.

const NOW = new Date('2027-07-01T00:00:00Z')
const SIX_MONTHS_BEFORE_NOW = new Date('2027-01-01T00:00:00Z')

const XERO_LIVE = { XERO_WRITE_ALLOWED_TENANT: '123e4567-e89b-12d3-a456-426614174000', XERO_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z' }
const MINTSOFT_GRANT = { MINTSOFT_WRITE_ALLOWED: 'https://wms.example.test|89' }

test('hold on (no grant, no live-from): nothing is deleted for any destination', () => {
  assert.deepEqual(shadowPruneCutoffs({}, NOW), {})
})

test('grant set but live-from unset or unreadable: still held, nothing deleted', () => {
  assert.equal(shadowHoldOffInstant('xero', { XERO_WRITE_ALLOWED_TENANT: XERO_LIVE.XERO_WRITE_ALLOWED_TENANT }, NOW), null)
  assert.equal(shadowHoldOffInstant('xero', { ...XERO_LIVE, XERO_WRITES_LIVE_FROM: '2026-12-12' }, NOW), null)
  assert.deepEqual(shadowPruneCutoffs({ ...XERO_LIVE, XERO_WRITES_LIVE_FROM: 'soon' }, NOW), {})
})

test('live-from set but grant absent: held, nothing deleted', () => {
  assert.equal(shadowHoldOffInstant('xero', { XERO_WRITES_LIVE_FROM: XERO_LIVE.XERO_WRITES_LIVE_FROM }, NOW), null)
})

test('live-from in the future: held, nothing deleted', () => {
  assert.equal(shadowHoldOffInstant('xero', { ...XERO_LIVE, XERO_WRITES_LIVE_FROM: '2027-08-01T00:00:00Z' }, NOW), null)
})

test('flipped less than 6 months ago: nothing deleted, even for old rows', () => {
  assert.deepEqual(shadowPruneCutoffs({ ...XERO_LIVE, XERO_WRITES_LIVE_FROM: '2027-02-01T00:00:00Z' }, NOW), {})
})

test('flipped more than 6 months ago: that destination only gets a cut-off of now minus 6 months', () => {
  const cutoffs = shadowPruneCutoffs({ ...XERO_LIVE, ...MINTSOFT_GRANT }, NOW)
  assert.deepEqual(Object.keys(cutoffs), ['xero'], 'mintsoft has a grant but no live-from, so it stays held')
  assert.equal(cutoffs.xero?.toISOString(), SIX_MONTHS_BEFORE_NOW.toISOString())
})

test('flip exactly 6 months ago is eligible; one ms later is not', () => {
  assert.ok(shadowPruneCutoffs({ ...XERO_LIVE, XERO_WRITES_LIVE_FROM: '2027-01-01T00:00:00Z' }, NOW).xero)
  assert.equal(shadowPruneCutoffs({ ...XERO_LIVE, XERO_WRITES_LIVE_FROM: '2027-01-01T00:00:00.001Z' }, NOW).xero, undefined)
})

test('a destination with several live steps waits for the LAST one (WooCommerce: steps M, W and X)', () => {
  const grant = { WC_WRITEBACK_ALLOWED_ORIGIN: 'https://shop.example.com' }
  const onlyM = { ...grant, MINTSOFT_WRITES_LIVE_FROM: '2026-12-01T00:00:00Z' }
  assert.equal(shadowHoldOffInstant('woocommerce', onlyM, NOW), null, 'steps W and X are not live yet')
  const all = { ...grant, MINTSOFT_WRITES_LIVE_FROM: '2026-12-01T00:00:00Z', WC_WRITES_LIVE_FROM: '2026-12-05T00:00:00Z', XERO_WRITES_LIVE_FROM: '2027-03-01T00:00:00Z' }
  assert.equal(shadowHoldOffInstant('woocommerce', all, NOW)?.toISOString(), '2027-03-01T00:00:00.000Z')
  assert.equal(shadowPruneCutoffs(all, NOW).woocommerce, undefined, 'latest step flipped under 6 months ago')
})

function fakeClient(batches: number[]) {
  const calls: unknown[][] = []
  return {
    calls,
    client: {
      $queryRaw: async (...args: unknown[]) => {
        calls.push(args)
        return [{ count: batches.shift() ?? 0 }]
      },
    },
  }
}

test('prune: issues no statement while the hold is on', async () => {
  const { client, calls } = fakeClient([5])
  assert.equal(await pruneOutboundShadowWrites(client, {}, NOW), 0)
  assert.equal(calls.length, 0)
})

test('prune: batches until a short batch, sums the counts, bounds the cut-off to the destination', async () => {
  const { client, calls } = fakeClient([SHADOW_PRUNE_BATCH_SIZE, SHADOW_PRUNE_BATCH_SIZE, 17])
  const deleted = await pruneOutboundShadowWrites(client, XERO_LIVE, NOW)
  assert.equal(deleted, 2 * SHADOW_PRUNE_BATCH_SIZE + 17)
  assert.equal(calls.length, 3)
  const values = (calls[0]![0] as { values: unknown[] }).values
  assert.ok(values.includes('xero'))
  assert.ok(values.some((v) => v instanceof Date && v.getTime() === SIX_MONTHS_BEFORE_NOW.getTime()))
  assert.ok(values.includes(SHADOW_PRUNE_BATCH_SIZE))
})

test('prune: a run is capped, the next night continues', async () => {
  const { client, calls } = fakeClient(Array(SHADOW_PRUNE_MAX_BATCHES + 10).fill(SHADOW_PRUNE_BATCH_SIZE))
  await pruneOutboundShadowWrites(client, XERO_LIVE, NOW)
  assert.equal(calls.length, SHADOW_PRUNE_MAX_BATCHES)
})
