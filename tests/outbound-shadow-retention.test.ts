import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SHADOW_PRUNE_BATCH_SIZE,
  SHADOW_PRUNE_MAX_BATCHES,
  SHADOW_SUMMARY_KEPT_KEYS,
  newShadowRetentionReport,
  compactOutboundShadowWrites,
  destinationEgressOpen,
  destinationEgressState,
  liveSinceSettingKey,
  monthsBeforeClamped,
  shadowCompactCutoff,
  acknowledgeStopNotice,
  stopNoticeSettingKey,
} from '@/lib/domain/outbound-shadow/retention'

// Owner-approved policy: shadow rows are kept whole for the held-off phase and 6 months after the destination's writes went live, then COMPACTED
// (never deleted: the readers of the table keep working). The 6 months count from when egress was first OBSERVED open.

const NOW = new Date('2027-07-01T00:00:00Z')
const XERO_ENV = {
  PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero',
  XERO_WRITE_ALLOWED_TENANT: '123e4567-e89b-12d3-a456-426614174000',
  XERO_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z',
}
const ALL_ATTESTED = new Set(['qoblex-stock-push-stopped', 'qoblex-xero-stopped', 'bridge-units-masked'])

function fakeClient(opts: { attested?: ReadonlySet<string>; settings?: Record<string, string>; batches?: number[]; attestationThrows?: boolean }) {
  const settings = new Map(Object.entries(opts.settings ?? {}))
  const batches = [...(opts.batches ?? [])]
  const statements: Array<{ sql: string; values: unknown[] }> = []
  const client = {
    settings,
    statements,
    $queryRaw: async (query: { sql: string; values: unknown[] }) => {
      statements.push({ sql: query.sql, values: query.values })
      return [{ count: batches.shift() ?? 0 }]
    },
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { value: settings.get(where.key)! } : null),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => { settings.set(where.key, create.value) },
      deleteMany: async ({ where }: { where: { key: string } }) => { settings.delete(where.key) },
    },
    writerAttestation: {
      findFirst: async ({ where }: { where: { kind: string } }) => {
        if (opts.attestationThrows) throw new Error('db down')
        return (opts.attested ?? ALL_ATTESTED).has(where.kind) ? { id: 'x' } : null
      },
    },
  }
  return client
}

test('egress open: the producer verdict with the confirmation on record', () => {
  assert.equal(destinationEgressOpen('xero', { env: XERO_ENV, now: NOW, attestations: ALL_ATTESTED }), true)
})

test('egress held: no grant, future live-from, hold not enforced, or the confirmation missing (attestation_missing)', () => {
  const ctx = (env: Record<string, string | undefined>, attestations: ReadonlySet<string> = ALL_ATTESTED) => ({ env, now: NOW, attestations })
  assert.equal(destinationEgressOpen('xero', ctx({})), false)
  assert.equal(destinationEgressOpen('xero', ctx({ ...XERO_ENV, XERO_WRITE_ALLOWED_TENANT: undefined })), false)
  assert.equal(destinationEgressOpen('xero', ctx({ ...XERO_ENV, XERO_WRITES_LIVE_FROM: '2027-08-01T00:00:00Z' })), false)
  assert.equal(destinationEgressOpen('xero', ctx({ ...XERO_ENV, PRODUCER_HOLD_ENFORCED_DESTINATIONS: undefined })), false)
  assert.equal(destinationEgressOpen('xero', ctx(XERO_ENV, new Set())), false, 'live-from reached but the owner has not confirmed the incumbent stopped')
})

test('month arithmetic clamps to the target month (31 Aug minus 6 months is 28 Feb)', () => {
  assert.equal(monthsBeforeClamped(new Date('2027-08-31T00:00:00Z'), 6).toISOString(), '2027-02-28T00:00:00.000Z')
  assert.equal(monthsBeforeClamped(new Date('2028-08-31T12:00:00Z'), 6).toISOString(), '2028-02-29T12:00:00.000Z')
  assert.equal(monthsBeforeClamped(new Date('2027-03-15T00:00:00Z'), 6).toISOString(), '2026-09-15T00:00:00.000Z')
  assert.equal(monthsBeforeClamped(new Date('2027-01-31T00:00:00Z'), 6).toISOString(), '2026-07-31T00:00:00.000Z')
})

test('cut-off: only once the destination has been live 6 months', () => {
  assert.equal(shadowCompactCutoff(new Date('2027-02-01T00:00:00Z'), NOW), null)
  assert.equal(shadowCompactCutoff(new Date('2027-01-01T00:00:00Z'), NOW)?.toISOString(), '2027-01-01T00:00:00.000Z')
  assert.equal(shadowCompactCutoff(new Date('2027-01-01T00:00:00.001Z'), NOW), null)
})

test('hold on: nothing is compacted and no stamp is kept', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-01-01T00:00:00.000Z' }, batches: [5] })
  assert.equal(await compactOutboundShadowWrites(client, {}, NOW), 0)
  assert.equal(client.statements.length, 0)
  assert.equal(client.settings.has(liveSinceSettingKey('xero')), false, 'a destination that reads held loses its stamp')
})

test('first night open: stamps the instant and compacts nothing, even with the live-from long past', async () => {
  const client = fakeClient({ batches: [5] })
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 0)
  assert.equal(client.statements.length, 0)
  assert.equal(client.settings.get(liveSinceSettingKey('xero')), NOW.toISOString())
})

test('confirmation missing: held, stamp removed, nothing compacted', async () => {
  const client = fakeClient({ attested: new Set(), settings: { [liveSinceSettingKey('xero')]: '2026-01-01T00:00:00.000Z' }, batches: [5] })
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 0)
  assert.equal(client.statements.length, 0)
  assert.equal(client.settings.has(liveSinceSettingKey('xero')), false)
})

test('rollback then re-grant: the stamp restarts, so second-phase rows are not compacted on the first night back', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: [7, 7] })
  await compactOutboundShadowWrites(client, {}, new Date('2027-05-01T00:00:00Z'))
  assert.equal(client.settings.has(liveSinceSettingKey('xero')), false)
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 0)
  assert.equal(client.statements.length, 0)
  assert.equal(client.settings.get(liveSinceSettingKey('xero')), NOW.toISOString())
})

test('a destination live under 6 months: nothing compacted', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2027-02-01T00:00:00.000Z' }, batches: [5] })
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 0)
  assert.equal(client.statements.length, 0)
})

test('live over 6 months: compacts in batches until a short batch, bound to the destination and the UTC cut-off, never deleting', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: [SHADOW_PRUNE_BATCH_SIZE, SHADOW_PRUNE_BATCH_SIZE, 17] })
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 2 * SHADOW_PRUNE_BATCH_SIZE + 17)
  assert.equal(client.statements.length, 3)
  const { sql, values } = client.statements[0]!
  assert.ok(values.includes('xero'))
  assert.ok(values.includes('2027-01-01T00:00:00.000Z'))
  assert.match(sql, /AT TIME ZONE 'UTC'/)
  assert.match(sql, /"compacted_at" IS NULL/)
  assert.match(sql, /FOR UPDATE SKIP LOCKED/)
  assert.doesNotMatch(sql, /DELETE/i)
  // The UPDATE re-checks the age predicate, so a row produced again between the select and the update is left alone.
  assert.equal((sql.match(/"last_produced_at" < /g) ?? []).length, 2)
})

test('a run is capped; the next night continues', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: Array(SHADOW_PRUNE_MAX_BATCHES + 10).fill(SHADOW_PRUNE_BATCH_SIZE) })
  await compactOutboundShadowWrites(client, XERO_ENV, NOW)
  assert.equal(client.statements.length, SHADOW_PRUNE_MAX_BATCHES)
})

test('an unreadable confirmation table compacts nothing', async () => {
  const client = fakeClient({ attestationThrows: true, settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: [5] })
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW), 0)
  assert.equal(client.statements.length, 0)
})

test('source scan: retention.ts contains no DELETE and no deleteMany on the shadow table, and the data-retention call is the only caller', async () => {
  const { readFileSync } = await import('node:fs')
  const text = readFileSync('lib/domain/outbound-shadow/retention.ts', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(text, /DELETE\s+FROM|outboundShadowWrite\s*\.\s*delete|TRUNCATE/i)
  assert.equal((text.match(/\bUPDATE\s+"outbound_shadow_writes"/g) ?? []).length, 1)
})

const MINTSOFT_ENV = {
  PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'mintsoft',
  MINTSOFT_WRITE_ALLOWED: 'https://api.mintsoft.co.uk|89',
  MINTSOFT_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z',
}
// WooCommerce's IMS-owned operations span steps M (meta, completions, tracking), W (stock, webhooks) and X (invoice note and document).
const WOO_ENV = {
  PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'woocommerce',
  WC_WRITEBACK_ALLOWED_ORIGIN: 'https://shop.example.com',
  MINTSOFT_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z',
  WC_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z',
  XERO_WRITES_LIVE_FROM: '2026-12-12T00:00:00Z',
}
const ctx = (env: Record<string, string | undefined>, attestations: ReadonlySet<string> = ALL_ATTESTED) => ({ env, now: NOW, attestations })

test('Mintsoft opens with its grant, its own live-from and the confirmation, and not without any of them', () => {
  assert.equal(destinationEgressState('mintsoft', ctx(MINTSOFT_ENV)), 'open')
  assert.equal(destinationEgressState('mintsoft', ctx({ ...MINTSOFT_ENV, MINTSOFT_WRITES_LIVE_FROM: '2027-08-01T00:00:00Z' })), 'held')
  assert.equal(destinationEgressState('mintsoft', ctx({ ...MINTSOFT_ENV, MINTSOFT_WRITE_ALLOWED: undefined })), 'held')
  assert.equal(destinationEgressState('mintsoft', ctx({ ...MINTSOFT_ENV, PRODUCER_HOLD_ENFORCED_DESTINATIONS: undefined })), 'legacy')
})

test('WooCommerce opens only when every step it spans is live: one step live and another held keeps it closed', () => {
  assert.equal(destinationEgressState('woocommerce', ctx(WOO_ENV)), 'open')
  // Only step M live.
  assert.equal(destinationEgressState('woocommerce', ctx({ ...WOO_ENV, WC_WRITES_LIVE_FROM: undefined, XERO_WRITES_LIVE_FROM: undefined })), 'held')
  // Steps M and W live, step X not yet reached.
  assert.equal(destinationEgressState('woocommerce', ctx({ ...WOO_ENV, XERO_WRITES_LIVE_FROM: '2027-08-01T00:00:00Z' })), 'held')
  // Step W not yet reached.
  assert.equal(destinationEgressState('woocommerce', ctx({ ...WOO_ENV, WC_WRITES_LIVE_FROM: '2027-08-01T00:00:00Z' })), 'held')
  assert.equal(destinationEgressOpen('woocommerce', ctx({ ...WOO_ENV, MINTSOFT_WRITES_LIVE_FROM: undefined })), false)
})

test('a destination with one step live and another held is never stamped or compacted, and loses a stamp it had', async () => {
  const partial = { ...WOO_ENV, XERO_WRITES_LIVE_FROM: undefined }
  const fresh = fakeClient({ batches: [5] })
  assert.equal(await compactOutboundShadowWrites(fresh, partial, NOW), 0)
  assert.equal(fresh.settings.has(liveSinceSettingKey('woocommerce')), false, 'no stamp while one step is held')
  assert.equal(fresh.statements.length, 0)
  const stamped = fakeClient({ settings: { [liveSinceSettingKey('woocommerce')]: '2026-01-01T00:00:00.000Z' }, batches: [5] })
  const report = newShadowRetentionReport()
  assert.equal(await compactOutboundShadowWrites(stamped, partial, NOW, report), 0)
  assert.equal(stamped.settings.has(liveSinceSettingKey('woocommerce')), false)
  assert.deepEqual(report.stampsRemoved, [{ destination: 'woocommerce', state: 'held' }])
})

test('Woo and Mintsoft each stamp on their first open night and compact after 6 months, bound to their own destination', async () => {
  for (const [destination, env] of [['woocommerce', WOO_ENV], ['mintsoft', MINTSOFT_ENV]] as const) {
    const first = fakeClient({ batches: [3] })
    assert.equal(await compactOutboundShadowWrites(first, env, NOW), 0)
    assert.equal(first.settings.get(liveSinceSettingKey(destination)), NOW.toISOString())
    const later = fakeClient({ settings: { [liveSinceSettingKey(destination)]: '2026-12-12T00:00:00.000Z' }, batches: [3] })
    assert.equal(await compactOutboundShadowWrites(later, env, NOW), 3)
    assert.ok(later.statements[0]!.values.includes(destination))
  }
})

test('a stamp removed because enforcement was switched off is reported as legacy, every night until the warning is persisted', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' } })
  const report = newShadowRetentionReport()
  await compactOutboundShadowWrites(client, {}, NOW, report)
  assert.deepEqual(report.stampsRemoved, [{ destination: 'xero', state: 'legacy' }])
  // The warning could not be written: the notice is still there, so the next night raises it again.
  const again = newShadowRetentionReport()
  await compactOutboundShadowWrites(client, {}, NOW, again)
  assert.deepEqual(again.stampsRemoved, [{ destination: 'xero', state: 'legacy' }], 'raised again while unacknowledged')
  await acknowledgeStopNotice(client, 'xero')
  const last = newShadowRetentionReport()
  await compactOutboundShadowWrites(client, {}, NOW, last)
  assert.deepEqual(last.stampsRemoved, [], 'acknowledged, so not raised again')
  assert.equal(client.settings.has(stopNoticeSettingKey('xero')), false)
})

test('a failure after earlier batches counts the rows already compacted and says so', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: [SHADOW_PRUNE_BATCH_SIZE, SHADOW_PRUNE_BATCH_SIZE] })
  const real = client.$queryRaw
  let calls = 0
  client.$queryRaw = async (query: { sql: string; values: unknown[] }) => {
    if (++calls === 3) throw new Error('lock timeout')
    return real(query)
  }
  const report = newShadowRetentionReport()
  assert.equal(await compactOutboundShadowWrites(client, XERO_ENV, NOW, report), 2 * SHADOW_PRUNE_BATCH_SIZE, 'the two committed batches are counted')
  assert.equal(report.failures.length, 1)
  assert.match(report.failures[0]!, new RegExp(`^xero: stopped after ${2 * SHADOW_PRUNE_BATCH_SIZE} row\\(s\\) compacted: lock timeout`))
})

test('the compaction SQL keeps exactly SHADOW_SUMMARY_KEPT_KEYS, as bound parameters', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z' }, batches: [1] })
  await compactOutboundShadowWrites(client, XERO_ENV, NOW)
  const { sql, values } = client.statements[0]!
  for (const key of SHADOW_SUMMARY_KEPT_KEYS) {
    assert.ok(values.includes(key), `${key} is bound`)
    assert.ok(!sql.includes(`'${key}'`), `${key} is not spliced into the SQL text`)
  }
  assert.match(sql, /e\.key IN \(\?,\?,\?\)/)
})

test('a failure while compacting is recorded, compacts nothing further for that destination, and does not stop the others', async () => {
  const client = fakeClient({ settings: { [liveSinceSettingKey('xero')]: '2026-12-12T00:00:00.000Z', [liveSinceSettingKey('mintsoft')]: '2026-12-12T00:00:00.000Z' }, batches: [2] })
  const real = client.$queryRaw
  let calls = 0
  client.$queryRaw = async (query: { sql: string; values: unknown[] }) => {
    calls++
    if (query.values.includes('mintsoft')) throw new Error('lock timeout')
    return real(query)
  }
  const report = newShadowRetentionReport()
  const compacted = await compactOutboundShadowWrites(client, { ...XERO_ENV, ...MINTSOFT_ENV, PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero,mintsoft' }, NOW, report)
  assert.equal(compacted, 2, 'xero still compacted')
  assert.equal(calls, 2)
  assert.equal(report.failures.length, 1)
  assert.match(report.failures[0]!, /^mintsoft: stopped after 0 row\(s\) compacted: lock timeout/)
})

test('an unreadable confirmation table is recorded in the report', async () => {
  const report = newShadowRetentionReport()
  await compactOutboundShadowWrites(fakeClient({ attestationThrows: true }), XERO_ENV, NOW, report)
  assert.equal(report.failures.length, 1)
  assert.match(report.failures[0]!, /confirmations unreadable/)
})
