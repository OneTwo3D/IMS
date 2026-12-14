import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * `outbound_shadow_writes` RETENTION AGAINST A REAL POSTGRES (switchover plan D2: kept whole for the held-off phase, compacted 6 months after
 * the destination's writes were first seen live).
 *
 * Retention COMPACTS, it never deletes: every reader of the table (the double-post guard, refund relief, daily-sync refund netting, the order
 * hard-delete guard, the WMS producer seam, allocation and payment-registration standing) reads "no row" as "not shadowed". Each reader below is
 * run with its own query shape against the original rows, then again after the REAL compaction has run, and must answer identically; a control
 * proves the compaction really changed the rows.
 *
 * Probe rows carry a unique subject id and are removed afterwards. The compaction is a whole-table job, so every test that runs it first REFUSES unless no
 * other row of the destination is eligible (a scratch database, as test:db uses) and afterwards asserts no row outside the probe set changed; the
 * writer confirmations it seeds are removed again and every `outbound_shadow_live_since_*` / `..._stop_notice_*` setting is snapshotted and restored.
 *
 * SCRATCH DATABASE ONLY. The compaction walks every destination (it deletes the live-since stamp of any destination that is not live under the test
 * environment) and the tests seed every writer-confirmation kind, which a running app on the same database would keep treating as given until it restarted.
 * Neither can be scoped to the probe destination, so load() REFUSES unless the database is the stamped, declared scratch database the concurrency tier
 * uses (`npm run db:stamp-scratch -- <name>` and IMS_CONCURRENCY_SCRATCH_DB=<name>; tests/concurrency/scratch-database-guard.ts). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/outbound-shadow-retention.test.ts would have been skipped.')
}

const ENV_KEYS = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM', 'MINTSOFT_WRITE_ALLOWED', 'MINTSOFT_WRITES_LIVE_FROM']
const XERO_LIVE = {
  PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero',
  XERO_WRITE_ALLOWED_TENANT: '123e4567-e89b-12d3-a456-426614174000',
  XERO_WRITES_LIVE_FROM: '2026-01-01T00:00:00Z',
}

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
  try {
    return await fn()
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

const monthsAgo = (months: number) => new Date(Date.now() - months * 30.5 * 24 * 3600 * 1000)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Refuses (throws, before any write) unless the connected database is stamped disposable FOR ITS OWN NAME and declared in IMS_CONCURRENCY_SCRATCH_DB, the
 * same two facts the concurrency tier requires (tests/concurrency/scratch-database-guard.ts). The tier's data probe ("no application rows") is NOT applied:
 * the other files of this tier have already written users and settings into the shared test database by the time this one runs.
 */
async function assertDisposableDatabase(db: { $queryRaw: (query: TemplateStringsArray) => Promise<unknown> }) {
  const { ALWAYS_REFUSED_DATABASE, SCRATCH_DATABASE_OPT_IN_ENV, expectedScratchDatabaseMarker } = await import('../concurrency/scratch-database-guard.ts')
  const rows = (await db.$queryRaw`SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`) as Array<{ name: string; comment: string | null }>
  const { name, comment } = rows[0] ?? { name: '', comment: null }
  const refuse = (why: string) => {
    throw new Error(`REFUSING to run tests/db/outbound-shadow-retention.test.ts against "${name}": ${why}. It runs the whole-table shadow compaction and seeds every writer confirmation; use a scratch database: npm run db:stamp-scratch -- <name>, then ${SCRATCH_DATABASE_OPT_IN_ENV}=<name>.`)
  }
  if (!name || ALWAYS_REFUSED_DATABASE.test(name)) refuse('the name is on the always-refused list')
  if (process.env[SCRATCH_DATABASE_OPT_IN_ENV] !== name) refuse(`${SCRATCH_DATABASE_OPT_IN_ENV} does not name it`)
  if (comment !== expectedScratchDatabaseMarker(name)) refuse('it carries no disposable stamp for its own name')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  await assertDisposableDatabase(db)
  const retention = await import('../../lib/domain/outbound-shadow/retention.ts')
  const { findShadowOfWork } = await import('../../lib/domain/outbound-shadow/record.ts')
  const { payloadDigest } = await import('../../lib/domain/outbound-shadow/digest.ts')
  const evidence = await import('../../lib/domain/outbound-shadow/durable-evidence.ts')
  return { db, retention, findShadowOfWork, payloadDigest, evidence }
}

/** The compaction acts on the whole table, not on probe rows: never run it where it would touch rows that are not ours. */
async function assertNoForeignEligibleRows(d: Awaited<ReturnType<typeof load>>, tag: string, destinations: string[]) {
  const foreign = await d.db.outboundShadowWrite.count({
    where: { destination: { in: destinations }, compactedAt: null, lastProducedAt: { lt: monthsAgo(5) }, NOT: { subjectId: { startsWith: `osr-${tag}` } } },
  })
  assert.equal(foreign, 0, `refusing to run: ${foreign} real shadow row(s) older than 5 months would be compacted irreversibly; run test:db against a scratch database`)
}

async function foreignFingerprint(d: Awaited<ReturnType<typeof load>>, tag: string) {
  const rows = await d.db.outboundShadowWrite.findMany({ where: { NOT: { subjectId: { startsWith: `osr-${tag}` } } }, select: { id: true, compactedAt: true, summary: true }, orderBy: { id: 'asc' } })
  return JSON.stringify(rows)
}

const RETENTION_SETTING_PREFIXES = ['outbound_shadow_live_since_', 'outbound_shadow_stop_notice_']

/** Every setting the compaction writes or deletes, whatever the destination, put back as it was when the test ends. */
async function snapshotRetentionSettings(d: Awaited<ReturnType<typeof load>>, t: { after: (fn: () => Promise<unknown>) => void }) {
  const where = { OR: RETENTION_SETTING_PREFIXES.map((prefix) => ({ key: { startsWith: prefix } })) }
  const before = await d.db.setting.findMany({ where, select: { key: true, value: true } })
  t.after(async () => {
    await d.db.setting.deleteMany({ where })
    for (const row of before) await d.db.setting.create({ data: row })
  })
}

async function seedAttestationsAndStamp(d: Awaited<ReturnType<typeof load>>, t: { after: (fn: () => Promise<unknown>) => void }, stamp: Date | null) {
  await snapshotRetentionSettings(d, t)
  const { WRITER_ATTESTATION_KINDS } = await import('../../lib/security/writer-attestation-constants.ts')
  const tag = `osr-att-${randomUUID()}`
  await d.db.writerAttestation.createMany({ data: WRITER_ATTESTATION_KINDS.map((kind) => ({ kind, userId: tag })) })
  const key = d.retention.liveSinceSettingKey('xero')
  if (stamp) await d.db.setting.upsert({ where: { key }, create: { key, value: stamp.toISOString() }, update: { value: stamp.toISOString() } })
  else await d.db.setting.deleteMany({ where: { key } })
  t.after(async () => {
    await d.db.writerAttestation.deleteMany({ where: { userId: tag } })
  })
}

test('RETENTION: reader decisions are identical for the original and the compacted rows; rows are never deleted', { skip }, async (t) => {
  const d = await load()
  const tag = randomUUID()
  const old = monthsAgo(8)
  const payload = { doc: tag }
  const ids = {
    order: `osr-${tag}-order`, refund: `osr-${tag}-refund`, ship: `osr-${tag}-ship`, batch: `osr-${tag}-batch-2026-01-01`,
    pay: `osr-${tag}-pay`, alloc: `osr-${tag}-alloc`, wms: `osr-${tag}-wms`, recent: `osr-${tag}-recent`,
  }
  const syncLogId = `sl-${tag}`
  t.after(() => d.db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: `osr-${tag}` } } }))
  const rich = (type: string, extra: Record<string, string> = {}) => ({ type, connector: 'xero', amount: '123.45', reference: 'INV-0001', customer: 'A. Person', ...extra })
  const row = (destination: string, operation: string, subjectType: string, subjectId: string, summary: object, last: Date, extra: Record<string, unknown> = {}) => ({
    destination, operation, subjectType, subjectId, payloadDigest: d.payloadDigest(payload), summary, reason: 'no_grant', owner: 'xeroom', phase: 'P1',
    cutoff: old, grantState: 'absent', firstProducedAt: old, lastProducedAt: last, occurrences: 3, ...extra,
  })
  await d.db.outboundShadowWrite.createMany({
    data: [
      row('xero', 'sales.invoice', 'SalesOrder', ids.order, rich('SALES_INVOICE', { keyDigest: sha('key-1') }), old, { accountingSyncLogId: syncLogId }),
      row('xero', 'inventory.journals', 'SalesOrderRefund', ids.refund, rich('REFUND_JOURNAL'), old),
      row('xero', 'sales.invoice', 'Shipment', ids.ship, rich('SALES_INVOICE'), old),
      row('xero', 'daily-batch', 'DailyBatch', ids.batch, rich('DAILY_BATCH'), old, { reason: 'incumbent_era_record' }),
      row('xero', 'payment.registration', 'SalesOrder', ids.pay, rich('INVOICE_PAYMENT', { paymentId: `p-${tag}` }), old),
      row('xero', 'inventory.journals', 'SalesOrder', ids.alloc, rich('ALLOCATION_REVERSAL'), old),
      row('mintsoft', 'order.create', 'SalesOrder', ids.wms, rich('ORDER'), old),
      // Produced 2 months ago: inside the window, so it must be left whole.
      row('xero', 'sales.invoice', 'SalesOrder', ids.recent, rich('SALES_INVOICE'), monthsAgo(2)),
    ],
  })

  const battery = async () => {
    const out: Record<string, unknown> = {}
    const work = (subjectId: string, extra: object = {}) => ({ destination: 'xero', operations: ['sales.invoice'], subjectType: 'SalesOrder', subjectId, payload, type: 'SALES_INVOICE', ...extra })
    // lib/domain/accounting/sync-log-row.ts: the double-post guard (content match with an idempotency key, and the subject-level match by type)
    out.doublePostContentKey = await d.findShadowOfWork(d.db, work(ids.order, { idempotencyKey: 'key-1' }))
    out.doublePostWrongKey = await d.findShadowOfWork(d.db, work(ids.order, { idempotencyKey: 'key-2' }))
    out.doublePostSubjectLevel = await d.findShadowOfWork(d.db, work(ids.order, { subjectLevel: true }))
    out.doublePostWrongType = await d.findShadowOfWork(d.db, work(ids.order, { subjectLevel: true, type: 'SALES_INVOICE_UPDATE' }))
    // lib/domain/sales/refund-service.ts ~2317: does a shadow name this sync row
    out.namesSyncLog = await d.evidence.shadowRecordNamesSyncLog(d.db, syncLogId)
    out.namesOtherSyncLog = await d.evidence.shadowRecordNamesSyncLog(d.db, `other-${tag}`)
    // refund-service ~2468, xero daily-sync ~2401, xero-daily-batch, allocated-level: shadowed refund journals
    out.refundJournals = await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'SalesOrderRefund', exactIds: [ids.refund], operations: ['inventory.journals'] }])
    // lib/domain/sales/order-delete-guard.ts ~551: the order and its shipments
    out.orderDeleteGuard = await d.evidence.findDurableShadowRecords(d.db, 'xero', [
      { subjectType: 'SalesOrder', exactIds: [ids.order] },
      { subjectType: 'Shipment', exactIds: [ids.ship] },
    ])
    // order-delete-guard ~786 / daily-batch-incumbent-era: era-bounded batch proof, by prefix, one per subject
    out.batchEra = await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'DailyBatch', idPrefixes: [`osr-${tag}-batch-`], operations: ['daily-batch'], eraBefore: new Date() }], { onePerSubject: true })
    // lib/connectors/wms/producer-seam.ts ~134 and ~156
    out.wmsOrderCreate = await d.evidence.findDurableShadowRecords(d.db, 'mintsoft', [{ subjectType: 'SalesOrder', exactIds: [ids.wms], operations: ['order.create'] }])
    out.wmsAnyOperation = await d.evidence.findDurableShadowRecords(d.db, 'mintsoft', [{ subjectType: 'SalesOrder', exactIds: [ids.wms] }])
    // allocation-service ~1276 and app/actions/sales.ts ~6109: summary-keyed standing
    out.allocationReversal = await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'SalesOrder', exactIds: [ids.alloc], operations: ['inventory.journals'], summaryEquals: { type: 'ALLOCATION_REVERSAL' } }])
    out.paymentRegistration = await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'SalesOrder', exactIds: [ids.pay], summaryEquals: { type: 'INVOICE_PAYMENT', paymentId: `p-${tag}` } }])
    out.paymentRegistrationOther = await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'SalesOrder', exactIds: [ids.pay], summaryEquals: { type: 'INVOICE_PAYMENT', paymentId: 'other' } }])
    return out
  }

  await assertNoForeignEligibleRows(d, tag, ['xero', 'mintsoft'])
  const foreignBefore = await foreignFingerprint(d, tag)
  await seedAttestationsAndStamp(d, t, monthsAgo(7))
  const before = await battery()
  // CONTROL: the battery really finds the rows (an all-empty answer would make the comparison vacuous).
  assert.ok(before.doublePostContentKey, 'double-post guard finds the shadow')
  assert.equal(before.doublePostWrongKey, null)
  assert.equal(before.namesSyncLog, true)
  assert.equal((before.refundJournals as unknown[]).length, 1)
  assert.equal((before.orderDeleteGuard as unknown[]).length, 2)
  assert.equal((before.batchEra as unknown[]).length, 1)
  assert.equal((before.wmsOrderCreate as unknown[]).length, 1)
  assert.equal((before.allocationReversal as unknown[]).length, 1)
  assert.equal((before.paymentRegistration as unknown[]).length, 1)
  assert.equal((before.paymentRegistrationOther as unknown[]).length, 0)

  const total = await d.db.outboundShadowWrite.count({ where: { subjectId: { startsWith: `osr-${tag}` } } })
  const compacted = await withEnv(XERO_LIVE, () => d.retention.compactOutboundShadowWrites(d.db))
  assert.ok(compacted >= 6, `compaction ran (${compacted})`)

  assert.equal(await d.db.outboundShadowWrite.count({ where: { subjectId: { startsWith: `osr-${tag}` } } }), total, 'no row is deleted')
  const after = await battery()
  assert.deepEqual(after, before, 'every reader answers exactly as it did before compaction')

  // CONTROL: the rows really are compacted, the recent one and the other destination's are not.
  const rows = await d.db.outboundShadowWrite.findMany({ where: { subjectId: { startsWith: `osr-${tag}` } } })
  const by = (id: string) => rows.find((r) => r.subjectId === id)!
  assert.ok(by(ids.order).compactedAt, 'old Xero row compacted')
  assert.deepEqual(by(ids.order).summary, { type: 'SALES_INVOICE', keyDigest: sha('key-1') }, 'only the keys a reader consults survive')
  assert.equal(by(ids.order).cutoff, null)
  assert.equal(by(ids.order).occurrences, 3)
  assert.equal(by(ids.recent).compactedAt, null, 'a row inside the window is left whole')
  assert.equal((by(ids.recent).summary as Record<string, unknown>).amount, '123.45')
  assert.equal(by(ids.wms).compactedAt, null, 'Mintsoft is not live (hold not enforced for it), so its rows are left whole')

  // A second run skips the compacted rows.
  assert.equal(await withEnv(XERO_LIVE, () => d.retention.compactOutboundShadowWrites(d.db)), 0)
  assert.equal(await foreignFingerprint(d, tag), foreignBefore, 'no row outside the probe set was touched')
})

test('RETENTION: nothing is compacted while the hold is on, and the stamp is removed', { skip }, async (t) => {
  const d = await load()
  const tag = randomUUID()
  t.after(() => d.db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: `osr-${tag}` } } }))
  await d.db.outboundShadowWrite.create({ data: { destination: 'xero', operation: 'sales.invoice', subjectType: 'SalesOrder', subjectId: `osr-${tag}-a`, payloadDigest: 'a'.repeat(64), summary: { amount: '1' }, reason: 'no_grant', owner: 'xeroom', phase: 'P1', grantState: 'absent', firstProducedAt: monthsAgo(30), lastProducedAt: monthsAgo(30) } })
  await assertNoForeignEligibleRows(d, tag, ['xero', 'mintsoft', 'woocommerce'])
  await seedAttestationsAndStamp(d, t, monthsAgo(12))
  assert.equal(await withEnv({}, () => d.retention.compactOutboundShadowWrites(d.db)), 0)
  assert.equal((await d.db.outboundShadowWrite.findFirstOrThrow({ where: { subjectId: `osr-${tag}-a` } })).compactedAt, null)
  assert.equal(await d.db.setting.findUnique({ where: { key: d.retention.liveSinceSettingKey('xero') } }), null)
})

test('RETENTION: first night live stamps the instant and compacts nothing, however old the rows', { skip }, async (t) => {
  const d = await load()
  const tag = randomUUID()
  t.after(() => d.db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: `osr-${tag}` } } }))
  await d.db.outboundShadowWrite.create({ data: { destination: 'xero', operation: 'sales.invoice', subjectType: 'SalesOrder', subjectId: `osr-${tag}-a`, payloadDigest: 'a'.repeat(64), summary: { amount: '1' }, reason: 'no_grant', owner: 'xeroom', phase: 'P1', grantState: 'absent', firstProducedAt: monthsAgo(30), lastProducedAt: monthsAgo(30) } })
  await assertNoForeignEligibleRows(d, tag, ['xero'])
  await seedAttestationsAndStamp(d, t, null)
  assert.equal(await withEnv(XERO_LIVE, () => d.retention.compactOutboundShadowWrites(d.db)), 0)
  assert.equal((await d.db.outboundShadowWrite.findFirstOrThrow({ where: { subjectId: `osr-${tag}-a` } })).compactedAt, null)
  assert.ok(await d.db.setting.findUnique({ where: { key: d.retention.liveSinceSettingKey('xero') } }), 'the first live night is stamped')
})

test('RETENTION: work produced again onto a compacted row still matches it, leaves it compacted, and Mintsoft compacts on its own live-from', { skip }, async (t) => {
  const d = await load()
  const tag = randomUUID()
  const old = monthsAgo(8)
  const payload = { doc: tag }
  t.after(() => d.db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: `osr-${tag}` } } }))
  const subjectId = `osr-${tag}-order`
  const wmsId = `osr-${tag}-wms`
  const base = { payloadDigest: d.payloadDigest(payload), reason: 'no_grant', owner: 'xeroom', phase: 'P1', grantState: 'absent', firstProducedAt: old, lastProducedAt: old, occurrences: 2 }
  await d.db.outboundShadowWrite.createMany({
    data: [
      { ...base, destination: 'xero', operation: 'sales.invoice', subjectType: 'SalesOrder', subjectId, summary: { type: 'SALES_INVOICE', amount: '9.99', keyDigest: sha('k') } },
      { ...base, destination: 'mintsoft', operation: 'order.create', subjectType: 'SalesOrder', subjectId: wmsId, summary: { type: 'ORDER', reference: 'SO-1' } },
    ],
  })
  await assertNoForeignEligibleRows(d, tag, ['xero', 'mintsoft'])
  const foreignBefore = await foreignFingerprint(d, tag)
  await seedAttestationsAndStamp(d, t, monthsAgo(7))
  const mintsoftKey = d.retention.liveSinceSettingKey('mintsoft')
  await d.db.setting.upsert({ where: { key: mintsoftKey }, create: { key: mintsoftKey, value: monthsAgo(7).toISOString() }, update: { value: monthsAgo(7).toISOString() } })
  const live = { ...XERO_LIVE, PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero,mintsoft', MINTSOFT_WRITE_ALLOWED: 'https://api.mintsoft.co.uk|89', MINTSOFT_WRITES_LIVE_FROM: '2026-01-01T00:00:00Z' }
  assert.ok(await withEnv(live, () => d.retention.compactOutboundShadowWrites(d.db)) >= 2)
  const compactedRow = await d.db.outboundShadowWrite.findFirstOrThrow({ where: { subjectId } })
  assert.ok(compactedRow.compactedAt)
  assert.deepEqual(compactedRow.summary, { type: 'SALES_INVOICE', keyDigest: sha('k') })
  assert.ok((await d.db.outboundShadowWrite.findFirstOrThrow({ where: { subjectId: wmsId } })).compactedAt, 'Mintsoft compacted once its own step is live')

  // The same work comes round again: the compacted row is counted (not duplicated), stays compacted, and every reader still matches it.
  const { recordOutboundShadow } = await import('../../lib/domain/outbound-shadow/record.ts')
  const recorded = await recordOutboundShadow(d.db, {
    destination: 'xero', operation: 'sales.invoice', subjectType: 'SalesOrder', subjectId, payload,
    summary: { type: 'SALES_INVOICE', amount: '9.99', keyDigest: sha('k') },
    decision: { disposition: 'SHADOW', reason: 'no_grant', owner: 'xeroom', phase: 'P1', cutoff: null, grant: 'absent' },
  })
  assert.equal(recorded.inserted, false)
  assert.equal(recorded.id, compactedRow.id)
  assert.equal(recorded.occurrences, 3)
  const again = await d.db.outboundShadowWrite.findFirstOrThrow({ where: { subjectId } })
  assert.equal(again.compactedAt?.getTime(), compactedRow.compactedAt?.getTime(), 'compacted_at is left as it was')
  assert.deepEqual(again.summary, compactedRow.summary, 'the summary is not refilled')
  assert.equal(await d.db.outboundShadowWrite.count({ where: { subjectId } }), 1)
  const work = { destination: 'xero', operations: ['sales.invoice'], subjectType: 'SalesOrder', subjectId, payload, type: 'SALES_INVOICE' }
  assert.equal((await d.findShadowOfWork(d.db, { ...work, idempotencyKey: 'k' }))?.id, compactedRow.id)
  assert.equal((await d.findShadowOfWork(d.db, { ...work, subjectLevel: true }))?.id, compactedRow.id)
  assert.equal((await d.evidence.findDurableShadowRecords(d.db, 'xero', [{ subjectType: 'SalesOrder', exactIds: [subjectId] }])).length, 1)
  // The row was produced again just now, so a further run leaves it alone.
  assert.equal(await withEnv(live, () => d.retention.compactOutboundShadowWrites(d.db)), 0)
  assert.equal(await foreignFingerprint(d, tag), foreignBefore, 'no row outside the probe set was touched')
})
