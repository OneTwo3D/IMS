import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'
import { postingRefusalMarkable } from '../../lib/domain/accounting/posting-refusal-kinds.ts'

/**
 * A SHADOW OCCUPIES ITS POSTING, AND AN EXPIRED PAYMENT SHADOW IS STILL FOUND, AGAINST A REAL DATABASE.
 *
 * Arms: (1) a posting shadowed while the hold stood is REFUSED (nothing sent, nothing queued, an operator-visible reason) when the same
 * posting is enqueued after the hold lifts, through the in-transaction enqueue and through the facade; (2) the same posting repeated while the
 * hold still stands is still shadowed (counted, one row); (3) the control: with no shadow behind it the same live enqueue queues; (4) an
 * INVOICE_PAYMENT shadow carries its payment id in the shadow summary, and the durable read finds it by that id after the sync row is gone
 * (and finds nothing for another payment of the same order).
 *
 * Fixtures are unique per run and removed afterwards. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). No vendor is contacted.
 *
 * Named mutations (shown red in the PR, restored from a copy, md5-verified):
 *  a  shadow-is-none          classifyPriorAttempts stops returning held_shadow: arms 1 go red (a live row is queued beside the shadow)
 *  b  summary-drops-payment   shadowSummary omits paymentId: arm 4 goes red
 *  c  durable-ignores-summary findDurableShadowRecords drops the summary condition: the "another payment" half of arm 4 goes red
 *  d  no-grant-never-occupies findShadowOfWork / shadowOccupiesAtLive treat only the owner reasons as occupying (the old rule): the parallel-run test goes red
 *  e  digest-only-identity    SUBJECT_OCCUPIED_SYNC_TYPES is empty: the edited-document test goes red
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/held-shadow-occupies.test.ts would have been skipped.')
}

const TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
const ENV_KEYS = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM']
const HELD = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' }
// Shadowed because the live-from instant is in the future: another writer owns the work (an OCCUPYING reason).
const OWNED_ELSEWHERE = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: '4f7f0c6e-1111-4222-8333-944455556666', XERO_WRITES_LIVE_FROM: '2099-01-01T00:00:00Z' }
const LIVE_ENV = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: TENANT, XERO_WRITES_LIVE_FROM: '2020-01-01T00:00:00Z' }
const SETTINGS = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true']] as const

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, accounting, { createAccountingSyncLogRow }, evidence] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/accounting.ts'),
    import('../../lib/domain/accounting/sync-log-row.ts'),
    import('../../lib/domain/outbound-shadow/durable-evidence.ts'),
  ])
  return { db, accounting, createAccountingSyncLogRow, evidence }
}
type Deps = Awaited<ReturnType<typeof deps>>

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
  try { return await fn() } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

async function withSettings<T>(db: Deps['db'], fn: () => Promise<T>): Promise<T> {
  // Shares the Xero switch rows with the other seam files: serialised by the same advisory lock.
  return db.$transaction(async (lockTx: { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }) => {
    await lockTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('test:xero-switch-settings'))`
    const before = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    try { return await fn() } finally {
      for (const [key] of SETTINGS) {
        const prior = before.find((row: { key: string }) => row.key === key)
        if (prior) await db.setting.update({ where: { key }, data: { value: prior.value } })
        else await db.setting.deleteMany({ where: { key } })
      }
    }
  }, { timeout: 600_000, maxWait: 600_000 })
}

async function cleanup(db: Deps['db'], referenceIds: string[]): Promise<void> {
  for (const referenceId of referenceIds) {
    const rows = await db.accountingSyncLog.findMany({ where: { referenceId: { startsWith: referenceId } }, select: { id: true } })
    for (const row of rows) await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: row.id } } }).catch(() => undefined)
    await db.accountingEvent.deleteMany({ where: { sourceEntityId: { startsWith: referenceId } } }).catch(() => undefined)
    await db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: referenceId } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { startsWith: referenceId } } })
    await db.activityLog.deleteMany({ where: { description: { contains: referenceId } } }).catch(() => undefined)
  }
}

const payload = (referenceId: string, date = '2026-06-01') => ({
  date,
  narration: `held shadow probe ${referenceId}`,
  lines: [
    { description: 'Inventory', accountCode: '630', debit: 16 },
    { description: 'Allocated Inventory', accountCode: '631', credit: 16 },
  ],
})

async function enqueueTx(d: Deps, referenceId: string, idempotencyKey: string) {
  let outcome: Awaited<ReturnType<typeof d.accounting.queueAccountingSyncTxWithOutcome>> | null = null
  await d.db.$transaction(async (tx: Tx) => {
    outcome = await d.accounting.queueAccountingSyncTxWithOutcome(tx, {
      type: 'UNEARNED_REV_REVERSAL', connector: 'xero', referenceType: 'CogsEntry', referenceId, payload: payload(referenceId), chartConnector: 'xero', idempotencyKey,
    })
  }, { timeout: 60_000, maxWait: 30_000 })
  return outcome!
}

const facade = (d: Deps, referenceId: string, idempotencyKey: string) => d.accounting.queueAccountingSync({
  type: 'UNEARNED_REV_REVERSAL', referenceType: 'CogsEntry', referenceId, payload: payload(referenceId), chartConnector: 'xero', idempotencyKey,
})

async function rowsOf(d: Deps, referenceId: string) {
  return d.db.accountingSyncLog.findMany({ where: { referenceId }, select: { id: true, status: true, settlementBasis: true }, orderBy: { createdAt: 'asc' } })
}

test('a posting shadowed under the hold is REFUSED when enqueued after the hold lifts (in-transaction enqueue): nothing queued, nothing sent, an operator-visible reason', { skip }, async (t) => {
  const d = await deps()
  const referenceId = `HSHAD-tx-${randomUUID()}`
  t.after(() => cleanup(d.db, [referenceId]))
  await withSettings(d.db, async () => {
    const shadowed = await withEnv(OWNED_ELSEWHERE, () => enqueueTx(d, referenceId, 'key-1'))
    assert.equal(shadowed.reason, 'shadowed')
    // Arm 2: a repeat while the hold still stands is shadowed again, not refused.
    const repeat = await withEnv(OWNED_ELSEWHERE, () => enqueueTx(d, referenceId, 'key-1'))
    assert.equal(repeat.reason, 'shadowed')
    assert.equal((await rowsOf(d, referenceId)).length, 1, 'the repeat wrote no second row')
    const after = await withEnv(LIVE_ENV, () => enqueueTx(d, referenceId, 'key-1'))
    const rows = await rowsOf(d, referenceId)
    console.log(`# after the hold lifts: outcome=${JSON.stringify(after)} rows=${JSON.stringify(rows.map((r) => [r.status, r.settlementBasis]))}`)
    assert.equal(after.queued, false)
    assert.equal(after.reason, 'refused')
    assert.deepEqual(rows.map((r) => [r.status, r.settlementBasis]), [['CANCELLED', 'HELD_SHADOW']], 'no live row beside the shadow')
    assert.equal(await d.db.integrationOutbox.count({ where: { idempotencyKey: { contains: rows[0]!.id } } }), 0)
    const logged = await d.db.activityLog.findMany({ where: { action: 'accounting_enqueue_refused_held_shadow', description: { contains: referenceId } }, select: { description: true } })
    assert.equal(logged.length, 1, 'the refusal is visible to the operator')
    assert.match(logged[0]!.description, /NOTHING WAS SENT/)
    assert.match(logged[0]!.description, /incumbent system owns this posting/)
    assert.match(logged[0]!.description, /do not re-post/)
  })
})

test('the same refusal through the FACADE (the Xero queue), and the control: with no shadow behind it the live enqueue queues', { skip }, async (t) => {
  const d = await deps()
  const held = `HSHAD-fac-${randomUUID()}`
  const clean = `HSHAD-ctl-${randomUUID()}`
  t.after(() => cleanup(d.db, [held, clean]))
  await withSettings(d.db, async () => {
    const shadowed = await withEnv(OWNED_ELSEWHERE, () => facade(d, held, 'key-2'))
    assert.equal(shadowed.reason, 'shadowed')
    const after = await withEnv(LIVE_ENV, () => facade(d, held, 'key-2'))
    const rows = await rowsOf(d, held)
    console.log(`# facade after the hold lifts: outcome=${JSON.stringify(after)} rows=${JSON.stringify(rows.map((r) => [r.status, r.settlementBasis]))}`)
    assert.equal(after.queued, false)
    assert.equal(after.reason, 'refused')
    assert.deepEqual(rows.map((r) => [r.status, r.settlementBasis]), [['CANCELLED', 'HELD_SHADOW']])
    assert.equal((await d.db.activityLog.count({ where: { action: 'accounting_enqueue_refused_held_shadow', description: { contains: held } } })), 1)
    // CONTROL: the identical enqueue, never shadowed, goes live under the same environment.
    const control = await withEnv(LIVE_ENV, () => facade(d, clean, 'key-3'))
    assert.equal(control.queued, true)
    assert.deepEqual((await rowsOf(d, clean)).map((r) => r.status), ['PENDING'])
  })
})

test('an INVOICE_PAYMENT shadow records its payment id; the durable read finds it by that id once the sync row has expired, and not for another payment', { skip }, async (t) => {
  const d = await deps()
  const orderId = `HSHAD-pay-${randomUUID()}`
  t.after(() => cleanup(d.db, [orderId]))
  await withEnv(OWNED_ELSEWHERE, async () => {
    await d.db.$transaction(async (tx: Tx) => {
      await d.createAccountingSyncLogRow(tx, {
        connector: 'xero', type: 'INVOICE_PAYMENT', status: 'PENDING', referenceType: 'SalesOrder', referenceId: orderId,
        payload: { paymentId: 'pay-A', paymentDate: '2026-06-01', amount: 10 },
      })
    })
  })
  const shadows = await d.db.outboundShadowWrite.findMany({ where: { subjectId: orderId }, select: { summary: true } })
  assert.equal(shadows.length, 1, 'PRECONDITION: the payment was shadowed')
  assert.deepEqual(shadows[0]!.summary, { type: 'INVOICE_PAYMENT', connector: 'xero', paymentId: 'pay-A' })
  // Retention deletes the sync row; the shadow record persists.
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  const ask = (paymentId: string) => d.evidence.findDurableShadowRecords(d.db, 'xero', [{
    subjectType: 'SalesOrder', exactIds: [orderId], summaryEquals: { type: 'INVOICE_PAYMENT', paymentId },
  }])
  assert.equal((await ask('pay-A')).length, 1)
  assert.equal((await ask('pay-B')).length, 0, 'another payment of the same order is not blocked by it')
})

test('EVERY creator, and RETENTION: with the hold off, a recorded shadow of the same work refuses a live row whether or not its sync row still exists; changed work is different work', { skip }, async (t) => {
  const d = await deps()
  const orderId = `HSHAD-any-${randomUUID()}`
  t.after(() => cleanup(d.db, [orderId]))
  const { HeldShadowOccupiedError } = await import('../../lib/domain/accounting/sync-log-row.ts')
  const make = (paymentDate = '2026-06-01', extra: Record<string, unknown> = {}) => d.db.$transaction(async (tx: Tx) =>
    d.createAccountingSyncLogRow(tx, {
      connector: 'xero', type: 'INVOICE_PAYMENT', status: 'PENDING', referenceType: 'SalesOrder', referenceId: orderId,
      payload: { paymentId: 'pay-R', paymentDate, amount: 10, ...extra },
    }))
  const shadowed = await withEnv(OWNED_ELSEWHERE, () => make())
  assert.ok(shadowed.shadowed, 'PRECONDITION: shadowed under the hold')
  // Sync row still there: refused, nothing written.
  await withEnv({}, async () => {
    await assert.rejects(() => make(), (e: unknown) => e instanceof HeldShadowOccupiedError)
    assert.equal((await d.db.accountingSyncLog.count({ where: { referenceId: orderId } })), 1)
  })
  // Retention deletes the sync row; the shadow record persists: still refused.
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  await withEnv({}, async () => {
    await assert.rejects(() => make(), (e: unknown) => e instanceof HeldShadowOccupiedError)
    assert.equal((await d.db.accountingSyncLog.count({ where: { referenceId: orderId } })), 0, 'nothing was written')
    // CHANGED work is different work (a new digest): it is created.
    const changed = await make('2026-06-02')
    assert.ok(changed.row, 'a different payload is not occupied by the shadow')
  })
})

test('a no_grant shadow occupies whenever it was made (no live-from, or made after the live-from instant before the grant was set): refused through the enqueue, the facade and the primitive', { skip }, async (t) => {
  const d = await deps()
  const ids = { tx: `HSHAD-cfg-${randomUUID()}`, fac: `HSHAD-cfgf-${randomUUID()}`, prim: `HSHAD-cfgp-${randomUUID()}` }
  t.after(() => cleanup(d.db, Object.values(ids)))
  const { HeldShadowOccupiedError } = await import('../../lib/domain/accounting/sync-log-row.ts')
  await withSettings(d.db, async () => {
    for (const [id, key] of [[ids.tx, 'cfg-1'], [ids.fac, 'cfg-2']] as const) {
      const first = await withEnv(HELD, () => (id === ids.tx ? enqueueTx(d, id, key) : facade(d, id, key)))
      assert.equal(first.reason, 'shadowed', 'PRECONDITION: shadowed for want of a grant')
      // NOT backdated: made after LIVE_ENV's live-from instant (2020), the "grant set late with a live-from already past" case.
      const after = await withEnv(LIVE_ENV, () => (id === ids.tx ? enqueueTx(d, id, key) : facade(d, id, key)))
      assert.equal(after.queued, false, `${id}: refused`)
      assert.deepEqual((await rowsOf(d, id)).map((r) => r.status), ['CANCELLED'])
    }
    const make = () => d.db.$transaction(async (tx: Tx) => d.createAccountingSyncLogRow(tx, {
      connector: 'xero', type: 'INVOICE_PAYMENT', status: 'PENDING', referenceType: 'SalesOrder', referenceId: ids.prim, payload: { paymentId: 'p', paymentDate: '2026-06-01' },
    }))
    await withEnv(HELD, make)
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: ids.prim } })
    await withEnv(LIVE_ENV, async () => { await assert.rejects(make, (e: unknown) => e instanceof HeldShadowOccupiedError, 'and from the durable record after retention') })
  })
})

test('the digest is content identity, not event identity: two events with the same content and DIFFERENT keys are not occupied by each other; the same key is; a shadow written before keys were recorded matches on content', { skip }, async (t) => {
  const d = await deps()
  const orderId = `HSHAD-key-${randomUUID()}`
  t.after(() => cleanup(d.db, [orderId]))
  const { HeldShadowOccupiedError } = await import('../../lib/domain/accounting/sync-log-row.ts')
  const make = (key: string | null) => d.db.$transaction(async (tx: Tx) => d.createAccountingSyncLogRow(tx, {
    connector: 'xero', type: 'UNEARNED_REV_REVERSAL', status: 'PENDING', referenceType: 'CogsEntry', referenceId: orderId,
    payload: { date: '2026-06-01', narration: 'same content', ...(key ? { _idempotencyKey: key } : {}) },
  }))
  assert.ok((await withEnv(OWNED_ELSEWHERE, () => make('purchase-receipt:po:R1'))).shadowed, 'PRECONDITION: R1 shadowed')
  await withEnv(LIVE_ENV, async () => {
    await assert.rejects(() => make('purchase-receipt:po:R1'), (e: unknown) => e instanceof HeldShadowOccupiedError, 'the same event is occupied')
    assert.ok((await make('purchase-receipt:po:R2')).row, 'a second event with identical content is a different posting')
  })
  // A shadow with no keyDigest (written before this change) still matches the same event: the digested content carries the payload's own key.
  await d.db.$executeRaw`UPDATE outbound_shadow_writes SET summary = summary - 'keyDigest' WHERE subject_id = ${orderId}`
  await withEnv(LIVE_ENV, async () => {
    await assert.rejects(() => make('purchase-receipt:po:R1'), (e: unknown) => e instanceof HeldShadowOccupiedError)
  })
})

test('a FOLLOW-UP enqueue over a shadow of the same work, after the hold lifts, is answered as ENQUEUED (terminal, not owed by IMS: the parent settles) with the shadow named in the activity log, and writes no row', { skip }, async (t) => {
  const d = await deps()
  const orderId = `HSHAD-fu-${randomUUID()}`
  t.after(() => cleanup(d.db, [orderId]))
  const { enqueueFollowUpSyncLog } = await import('../../lib/connectors/xero/sync-processor.ts')
  const run = () => enqueueFollowUpSyncLog('INVOICE_PAYMENT', 'SalesOrder', orderId,
    { paymentId: 'pay-F', paymentDate: '2026-06-01', amount: 10 } as never,
    { from: 'postedRow', record: { payload: { paymentId: 'pay-F' }, connectionProvenance: null } } as never)
  const shadowedOutcome = await withEnv(OWNED_ELSEWHERE, run)
  assert.equal(shadowedOutcome.enqueued, true)
  assert.equal(await d.db.accountingSyncLog.count({ where: { referenceId: orderId, status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' } }), 1, 'PRECONDITION: the follow-up was shadowed')
  const after = await withEnv(LIVE_ENV, run)
  assert.equal(after.enqueued, true, 'terminal and not owed by IMS: not a refusal that would FAIL and re-run the parent')
  assert.equal(await d.db.accountingSyncLog.count({ where: { referenceId: orderId } }), 1, 'no live row beside the shadow')
  assert.equal(await d.db.activityLog.count({ where: { action: 'accounting_enqueue_refused_held_shadow', description: { contains: orderId } } }), 1)
})


test('THE DOCUMENTED PARALLEL RUN: a shadow made with NO grant and NO live-from (reason no_grant) occupies once the hold lifts; through the enqueue, the facade and (after retention) the durable record', { skip }, async (t) => {
  const d = await deps()
  const ids = { tx: `HSHAD-par-${randomUUID()}`, fac: `HSHAD-parf-${randomUUID()}`, prim: `HSHAD-parp-${randomUUID()}` }
  t.after(() => cleanup(d.db, Object.values(ids)))
  const { HeldShadowOccupiedError } = await import('../../lib/domain/accounting/sync-log-row.ts')
  await withSettings(d.db, async () => {
    for (const [id, key] of [[ids.tx, 'par-1'], [ids.fac, 'par-2']] as const) {
      const first = await withEnv(HELD, () => (id === ids.tx ? enqueueTx(d, id, key) : facade(d, id, key)))
      assert.equal(first.reason, 'shadowed', 'PRECONDITION: shadowed for want of a grant, the agreed parallel-run state')
      const record = await d.db.outboundShadowWrite.findMany({ where: { subjectId: id }, select: { reason: true } })
      assert.deepEqual(record.map((r: { reason: string }) => r.reason), ['no_grant'])
      const after = await withEnv(LIVE_ENV, () => (id === ids.tx ? enqueueTx(d, id, key) : facade(d, id, key)))
      assert.equal(after.queued, false, `${id}: refused, the incumbent owns it`)
      assert.equal(after.reason, 'refused')
      assert.deepEqual((await rowsOf(d, id)).map((r) => r.status), ['CANCELLED'], 'no live row beside the shadow')
    }
    // After retention (the sync row gone) the durable record still occupies.
    const make = () => d.db.$transaction(async (tx: Tx) => d.createAccountingSyncLogRow(tx, {
      connector: 'xero', type: 'INVOICE_PAYMENT', status: 'PENDING', referenceType: 'SalesOrder', referenceId: ids.prim, payload: { paymentId: 'p', paymentDate: '2026-06-01' },
    }))
    await withEnv(HELD, make)
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: ids.prim } })
    await withEnv(LIVE_ENV, async () => { await assert.rejects(make, (e: unknown) => e instanceof HeldShadowOccupiedError) })
  })
})

test('SUBJECT-LEVEL: once the hold stops shadowing, an EDITED document (new payload, new payload-hashed key and digest) is refused over the shadow of the same subject, and a different subject is not', { skip }, async (t) => {
  const d = await deps()
  const orderId = `HSHAD-sub-${randomUUID()}`
  const billId = `HSHAD-bill-${randomUUID()}`
  const otherId = `HSHAD-subo-${randomUUID()}`
  t.after(() => cleanup(d.db, [orderId, billId, otherId]))
  const { HeldShadowOccupiedError } = await import('../../lib/domain/accounting/sync-log-row.ts')
  const { accountingPayloadKey } = await import('../../lib/accounting/payload-key.ts')
  const document = (type: 'SALES_INVOICE' | 'PURCHASE_INVOICE', referenceType: string, referenceId: string, total: number) => {
    const payload = { date: '2026-06-01', total, lines: [{ description: 'x', amount: total }] }
    return d.db.$transaction(async (tx: Tx) => d.createAccountingSyncLogRow(tx, {
      connector: 'xero', type, status: 'PENDING', referenceType, referenceId,
      payload: { ...payload, _idempotencyKey: accountingPayloadKey(`doc:${referenceId}`, payload) },
    }))
  }
  // A sales invoice (hold no longer enforced: legacy) and a bill (live, IMS-owned in P2).
  assert.ok((await withEnv(OWNED_ELSEWHERE, () => document('SALES_INVOICE', 'SalesOrder', orderId, 10))).shadowed, 'PRECONDITION: the invoice was shadowed')
  assert.ok((await withEnv(OWNED_ELSEWHERE, () => document('PURCHASE_INVOICE', 'PurchaseInvoice', billId, 10))).shadowed, 'PRECONDITION: the bill was shadowed')
  await withEnv({}, async () => {
    await assert.rejects(() => document('SALES_INVOICE', 'SalesOrder', orderId, 12), (e: unknown) => e instanceof HeldShadowOccupiedError, 'the edited order is the same invoice')
    assert.equal(await d.db.accountingSyncLog.count({ where: { referenceId: orderId } }), 1, 'nothing written')
    assert.ok((await document('SALES_INVOICE', 'SalesOrder', otherId, 10)).row, 'CONTROL: another order with the same content is created')
  })
  // An UPDATE shadow shares the bill's operation but is not a create: it does not occupy one.
  const updateOnly = `HSHAD-upd-${randomUUID()}`
  t.after(() => cleanup(d.db, [updateOnly]))
  await withEnv(OWNED_ELSEWHERE, () => d.db.$transaction(async (tx: Tx) => d.createAccountingSyncLogRow(tx, {
    connector: 'xero', type: 'PURCHASE_INVOICE_UPDATE', status: 'PENDING', referenceType: 'PurchaseInvoice', referenceId: updateOnly, payload: { date: '2026-06-01', total: 3 },
  })))
  await withEnv(LIVE_ENV, async () => {
    assert.ok((await document('PURCHASE_INVOICE', 'PurchaseInvoice', updateOnly, 10)).row, 'an update shadow does not occupy a create')
    await assert.rejects(() => document('PURCHASE_INVOICE', 'PurchaseInvoice', billId, 12), (e: unknown) => e instanceof HeldShadowOccupiedError, 'the edited bill is the same bill')
    assert.equal(await d.db.accountingSyncLog.count({ where: { referenceId: billId } }), 1, 'nothing written')
  })
})

test('EVERY held-shadow refusal leaves ONE exception-inbox entry the operator can mark handled: the Xero queue (facade), the in-transaction enqueue (not asked for outstanding refusals), a follow-up; repeats do not add rows', { skip }, async (t) => {
  const d = await deps()
  const ids = { fac: `HSHAD-ibx-${randomUUID()}`, tx: `HSHAD-ibxt-${randomUUID()}`, fu: `HSHAD-ibxf-${randomUUID()}` }
  t.after(async () => { await cleanup(d.db, Object.values(ids)); await d.db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: Object.values(ids) } } }) })
  const { enqueueFollowUpSyncLog } = await import('../../lib/connectors/xero/sync-processor.ts')
  await withSettings(d.db, async () => {
    await withEnv(OWNED_ELSEWHERE, async () => { await facade(d, ids.fac, 'ibx-1'); await enqueueTx(d, ids.tx, 'ibx-2') })
    await withEnv(LIVE_ENV, async () => {
      for (let i = 0; i < 2; i += 1) {
        assert.equal((await facade(d, ids.fac, 'ibx-1')).queued, false)
        assert.equal((await enqueueTx(d, ids.tx, 'ibx-2')).queued, false)
      }
    })
    for (const id of [ids.fac, ids.tx]) {
      const rows = await d.db.accountingPostingRefusal.findMany({ where: { referenceId: id }, select: { reason: true, kind: true } })
      assert.deepEqual(rows.map((r: { reason: string }) => r.reason), ['held_shadow_prior_attempt'], `${id}: one inbox entry after two refusals`)
      assert.equal(postingRefusalMarkable(rows[0].kind), true, `${id}: its kind (${rows[0].kind}) can be taken and marked handled`)
    }
    const run = () => enqueueFollowUpSyncLog('INVOICE_PAYMENT', 'SalesOrder', ids.fu,
      { paymentId: 'pay-I', paymentDate: '2026-06-01', amount: 10 } as never,
      { from: 'postedRow', record: { payload: { paymentId: 'pay-I' }, connectionProvenance: null } } as never)
    await withEnv(OWNED_ELSEWHERE, run)
    await withEnv(LIVE_ENV, async () => { await run(); await run() })
    const rows = await d.db.accountingPostingRefusal.findMany({ where: { referenceId: ids.fu }, select: { reason: true, kind: true } })
    assert.deepEqual(rows.map((r: { reason: string }) => r.reason), ['held_shadow_prior_attempt'], 'follow-up: one inbox entry')
    assert.equal(postingRefusalMarkable(rows[0].kind), true, `follow-up: its kind (${rows[0].kind}) can be taken and marked handled`)
  })
})
