import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { ledgerStanding, isShadowedObligation, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { classifyPriorAttempts } from '@/lib/domain/accounting/prior-posting-evidence'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '@/lib/security/producer-disposition-constants'
import { OUTBOUND_GRANT_ENV } from '@/lib/security/outbound-write-hold-constants'

/**
 * THE XERO PRODUCER SEAM AT THE ONE PRIMITIVE, AND THE DIFFERENTIAL: SAME INPUTS, SWITCH OFF vs ON.
 *
 * Driven through the real createAccountingSyncLogRow with a recording client. The database facts (the unique key, the
 * counting of repeats) are proved against a real Postgres in tests/db/xero-producer-seam.test.ts and
 * tests/concurrency/producer-shadow-race.concurrent.test.ts; here the double stands in for them and the SHAPE of what is
 * written is asserted.
 *
 * Named mutations (shown red in the PR, restored from a copy, md5-verified):
 *  a  shadow-queues-a-row   the shadow branch writes status PENDING: the "shadow is CANCELLED / HELD_SHADOW" arm goes red
 *  b  live-without-grant    the seam answers live when no grant is set: the ungranted arm goes red
 *  c  seam-bypassed         createAccountingSyncLogRow stops asking the seam: the shadow arms go red
 *  d  hold-before-suppress  the seam is asked before the hand-post suppression read: the suppression arm goes red
 */

// The activity log would otherwise reach for a real database from the suppression report and the refusal clear.
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })
async function createAccountingSyncLogRow(client: never, data: never) {
  const primitive = await import('@/lib/domain/accounting/sync-log-row')
  return primitive.createAccountingSyncLogRow(client, data)
}

const TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
const ENV_KEYS = [PRODUCER_HOLD_ENFORCED_ENV, OUTBOUND_GRANT_ENV.xero, PRODUCER_CUTOFF_ENV.xero]

function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

type Recorded = { creates: Array<Record<string, unknown>>; shadowUpserts: number; durableSql: string[]; shadowUpsertSql: string[]; rowQueries: Array<Record<string, unknown>> }

function recordingClient(options: { suppressed?: boolean; shadowTable?: 'ok' | 'fails' | 'repeat'; durableShadow?: boolean; shadowRow?: boolean } = {}) {
  const recorded: Recorded = { creates: [], shadowUpserts: 0, durableSql: [], shadowUpsertSql: [], rowQueries: [] }
  const client = {
    accountingSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        recorded.creates.push(data)
        return { id: `row-${recorded.creates.length}`, ...data }
      },
      // The sync-row half of subject-level occupancy: a HELD_SHADOW row of the subject, whether or not its durable record was written.
      findFirst: async (args: { where: Record<string, unknown> }) => { recorded.rowQueries.push(args.where); return options.shadowRow ? { id: 'row-shadow' } : null },
    },
    accountingPostingRefusal: options.suppressed
      ? { findUnique: async () => ({ suppressedAt: new Date('2026-05-01T00:00:00Z'), resolvedBy: 'operator', handPostClaimedAt: null, handPostClaimedBy: null }) }
      : { findUnique: async () => null },
    $queryRaw: async (query: { strings?: readonly string[] }) => {
      const text = (query.strings ?? []).join('?')
      if (!text.includes('outbound_shadow_writes')) return []
      if (text.includes('shadow_of_work')) recorded.durableSql.push(text)
      else recorded.shadowUpsertSql.push(text)
      if (text.includes('shadow_of_work')) return options.durableShadow ? [{ id: 'shadow-durable', accounting_sync_log_id: null, shadow_of_work: true }] : []
      recorded.shadowUpserts += 1
      if (options.shadowTable === 'fails') throw new Error('relation "outbound_shadow_writes" does not exist')
      if (options.shadowTable === 'repeat') {
        return [{ id: 'shadow-1', inserted: false, occurrences: 2, accounting_sync_log_id: 'row-existing', sync_row_exists: true }]
      }
      return [{ id: 'shadow-1', inserted: true, occurrences: 1, accounting_sync_log_id: null, sync_row_exists: false }]
    },
    $executeRaw: async () => 1,
  }
  return { client, recorded }
}

const row = (over: Record<string, unknown> = {}) => ({
  connector: 'xero',
  type: 'PURCHASE_INVOICE',
  status: 'PENDING',
  referenceType: 'PurchaseOrder',
  referenceId: 'po-1',
  payload: { date: '2026-06-01', _idempotencyKey: 'k-1', amount: 12.5 },
  ...over,
})

test('DIFFERENTIAL, switch OFF: with no grants set the row is created exactly as before, PENDING, and no shadow is recorded', async () => {
  await withEnv({}, async () => {
    const { client, recorded } = recordingClient()
    const result = await createAccountingSyncLogRow(client as never, row() as never)
    console.log(`# switch off: result=${JSON.stringify(result)} creates=${recorded.creates.length} shadowUpserts=${recorded.shadowUpserts}`)
    assert.equal(recorded.creates.length, 1)
    assert.equal(recorded.creates[0]!.status, 'PENDING')
    assert.equal(recorded.creates[0]!.settlementBasis, undefined)
    assert.equal(recorded.creates[0]!.abandonedBeforeRemoteCall, undefined)
    assert.deepEqual(result, { row: { id: 'row-1', ...row() }, suppressed: null })
    assert.equal(recorded.shadowUpserts, 0)
  })
})

test('DIFFERENTIAL, switch ON and no grant (the P0/P1 posture): NO queued row is created; a CANCELLED / HELD_SHADOW row is, and it reads as a shadow (not proof of absence)', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client, recorded } = recordingClient()
    const result = await createAccountingSyncLogRow(client as never, row() as never)
    console.log(`# switch on, ungranted: creates=${JSON.stringify(recorded.creates.map((c) => [c.status, c.settlementBasis, c.abandonedBeforeRemoteCall]))} shadowUpserts=${recorded.shadowUpserts}`)
    assert.equal(recorded.shadowUpserts, 1, 'precondition: the shadow was recorded')
    assert.equal(recorded.creates.length, 1)
    const written = recorded.creates[0]!
    assert.equal(written.status, 'CANCELLED')
    assert.notEqual(written.status, 'PENDING')
    assert.equal(written.settlementBasis, 'HELD_SHADOW')
    assert.equal(written.abandonedBeforeRemoteCall, true)
    assert.equal(written.externalTransactionId, null)
    assert.match(String(written.errorMessage), /^Not sent by IMS: writes to Xero are held on this installation/)
    assert.match(String(written.errorMessage), /Owner of this operation in the current phase: Qoblex/)
    assert.equal(result.row, null)
    assert.ok(result.shadowed, 'the caller is told it is a shadow')
    assert.equal(result.suppressed, null)
    const standing = { status: String(written.status), externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: String(written.settlementBasis) }
    assert.equal(ledgerStanding(standing), 'SHADOW_NOT_SENT_BY_IMS')
    assert.equal(isShadowedObligation(standing), true)
  })
})

test('switch ON + the full grant, an IMS-owned type, a date after the cut-off: the row is created LIVE, byte-for-byte what the switch-off run creates', async () => {
  const live = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT, [PRODUCER_CUTOFF_ENV.xero]: '2026-01-01T00:00:00Z' }
  const off = recordingClient()
  await withEnv({}, () => createAccountingSyncLogRow(off.client as never, row() as never))
  const on = recordingClient()
  await withEnv(live, () => createAccountingSyncLogRow(on.client as never, row() as never))
  console.log(`# live write: off=${JSON.stringify(off.recorded.creates)} on=${JSON.stringify(on.recorded.creates)}`)
  assert.equal(on.recorded.creates.length, 1)
  assert.deepEqual(on.recorded.creates, off.recorded.creates, 'the live row is identical with the switch on and the switch off')
  assert.equal(on.recorded.shadowUpserts, 0)
})

test('switch ON + the full grant but the operation belongs to Xeroom (SALES_INVOICE): still a shadow, with the owner named', async () => {
  const live = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT, [PRODUCER_CUTOFF_ENV.xero]: '2026-01-01T00:00:00Z' }
  await withEnv(live, async () => {
    const { client, recorded } = recordingClient()
    const result = await createAccountingSyncLogRow(client as never, row({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'so-1' }) as never)
    assert.ok(result.shadowed)
    assert.equal(recorded.creates[0]!.status, 'CANCELLED')
    assert.match(String(recorded.creates[0]!.errorMessage), /Owner of this operation in the current phase: Xeroom/)
    assert.match(String(recorded.creates[0]!.errorMessage), /another writer owns this operation in the current phase/)
  })
})

test('a REPEAT of shadowed work writes no second row: the shadow store names the row that already carries it', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client, recorded } = recordingClient({ shadowTable: 'repeat' })
    const result = await createAccountingSyncLogRow(client as never, row() as never)
    assert.deepEqual(result, { row: null, suppressed: null, shadowed: { id: 'row-existing' } })
    assert.equal(recorded.creates.length, 0, 'no new sync-log row')
    assert.equal(recorded.shadowUpserts, 1, 'precondition: the repeat was counted')
  })
})

test('LOST EVIDENCE IS NEVER LOST WORK: a failed shadow record still leaves the CANCELLED shadow row, and nothing queued', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client, recorded } = recordingClient({ shadowTable: 'fails' })
    const originalError = console.error
    const logged: string[] = []
    console.error = (...args: unknown[]) => { logged.push(args.join(' ')) }
    try {
      const result = await createAccountingSyncLogRow(client as never, row() as never)
      assert.ok(result.shadowed)
    } finally { console.error = originalError }
    assert.equal(recorded.shadowUpserts, 1, 'precondition: the record was attempted and failed')
    assert.equal(recorded.creates.length, 1)
    assert.equal(recorded.creates[0]!.status, 'CANCELLED')
    assert.ok(logged.some((line) => /could not record the shadow/.test(line)), 'and it is reported')
  })
})

test('HAND-POST SUPPRESSION WINS OVER A SHADOW: a posting marked handled by hand is answered as such, no shadow is recorded and nothing is written', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client, recorded } = recordingClient({ suppressed: true })
    const result = await createAccountingSyncLogRow(client as never, row() as never)
    console.log(`# suppressed + enforced: ${JSON.stringify(result)} creates=${recorded.creates.length} shadowUpserts=${recorded.shadowUpserts}`)
    assert.deepEqual(result, { row: null, suppressed: 'handled_by_hand' })
    assert.equal(recorded.creates.length, 0)
    assert.equal(recorded.shadowUpserts, 0)
  })
})

test('a shadow does not clear an outstanding refusal (it is not a posting): no refusal table write happens on the shadow path', async () => {
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client } = recordingClient()
    let refusalWrites = 0
    ;(client.accountingPostingRefusal as Record<string, unknown>).updateMany = async () => { refusalWrites += 1; return { count: 0 } }
    ;(client.accountingPostingRefusal as Record<string, unknown>).deleteMany = async () => { refusalWrites += 1; return { count: 0 } }
    ;(client.accountingPostingRefusal as Record<string, unknown>).update = async () => { refusalWrites += 1; return {} }
    await createAccountingSyncLogRow(client as never, row() as never)
    assert.equal(refusalWrites, 0)
  })
})

test('A SHADOW OCCUPIES THE SLOT: the prior-attempt verdict over a shadow row is held_shadow, so a later LIVE enqueue for the same key is refused, not created beside it', () => {
  const shadow = { id: 'row-shadow', status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: 'HELD_SHADOW' }
  assert.equal(workSlotStanding(shadow).slot, 'FREE', 'PRECONDITION: a shadow does not hold the partial-index work slot; the classifier is what refuses')
  assert.deepEqual(classifyPriorAttempts([shadow]), { kind: 'held_shadow', syncLogId: 'row-shadow' })
  // The control: the same row WITHOUT the basis is an orphan-sweep cancellation and frees the key, and a real queued row does not.
  assert.deepEqual(classifyPriorAttempts([{ ...shadow, settlementBasis: null }]), { kind: 'none' })
  assert.equal(classifyPriorAttempts([{ ...shadow, status: 'PENDING', settlementBasis: null, abandonedBeforeRemoteCall: null }]).kind, 'live')
  // A shadow beside a queued row changes nothing about the queued row's verdict; beside a document it is outranked too.
  assert.equal(classifyPriorAttempts([shadow, { id: 'row-live', status: 'PENDING', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null }]).kind, 'live')
  assert.equal(classifyPriorAttempts([shadow, { id: 'row-doc', status: 'FAILED', externalTransactionId: 'DOC-1', abandonedBeforeRemoteCall: null, settlementBasis: null }]).kind, 'posted')
})

test('a prior shadow with the hold now SENDING refuses before any write; with the hold still shadowing the repeat is shadowed again', async () => {
  const { HeldShadowOccupiedError } = await import('@/lib/domain/accounting/sync-log-row')
  const primitive = await import('@/lib/domain/accounting/sync-log-row')
  // Hold off (legacy: nothing shadows, the write would be live): REFUSED, nothing created.
  await withEnv({}, async () => {
    const { client, recorded } = recordingClient()
    await assert.rejects(
      () => primitive.createAccountingSyncLogRow(client as never, row() as never, { priorShadowSyncLogId: 'row-shadow' }),
      (error: unknown) => error instanceof HeldShadowOccupiedError && error.priorShadowSyncLogId === 'row-shadow' && error.verdict === 'legacy',
    )
    assert.equal(recorded.creates.length, 0, 'nothing written')
    // The control: without the prior shadow the same call writes the live row.
    const control = recordingClient()
    const created = await primitive.createAccountingSyncLogRow(control.client as never, row() as never)
    assert.ok(created.row)
  })
  // Hold enforced and still shadowing: a repeat is recorded as a shadow, not refused.
  await withEnv({ [PRODUCER_HOLD_ENFORCED_ENV]: 'xero' }, async () => {
    const { client, recorded } = recordingClient({ shadowTable: 'repeat' })
    const result = await primitive.createAccountingSyncLogRow(client as never, row() as never, { priorShadowSyncLogId: 'row-shadow' })
    assert.ok(result.shadowed)
    assert.equal(recorded.creates.length, 0, 'the repeat counts an occurrence and writes no row')
  })
})

test('EVERY creator is held to a recorded shadow: with the seam SENDING and a durable shadow of the same work on record, the primitive refuses before any write, with no sync row to read', async () => {
  const { HeldShadowOccupiedError, createAccountingSyncLogRow: create } = await import('@/lib/domain/accounting/sync-log-row')
  await withEnv({}, async () => {
    const { client, recorded } = recordingClient({ durableShadow: true })
    await assert.rejects(
      // No priorShadowSyncLogId: the caller (a follow-up enqueue) never looked at shadows.
      () => create(client as never, row({ type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-1', payload: { paymentId: 'p1', paymentDate: '2026-06-01' } }) as never),
      (error: unknown) => error instanceof HeldShadowOccupiedError && /shadow record shadow-durable/.test(error.priorShadowSyncLogId),
    )
    assert.equal(recorded.creates.length, 0)
    // Control: no durable shadow, same call, writes the live row.
    const control = recordingClient()
    assert.ok((await create(control.client as never, row({ type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-1', payload: { paymentId: 'p1', paymentDate: '2026-06-01' } }) as never)).row)
  })
})

test('unresolved OUTRANKS held_shadow: a failed IMS attempt that may have landed is named first, as on development', () => {
  const shadow = { id: 'row-shadow', status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: 'HELD_SHADOW' }
  const failed = { id: 'row-failed', status: 'FAILED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null }
  assert.deepEqual(classifyPriorAttempts([shadow, failed]), { kind: 'unresolved', syncLogId: 'row-failed' })
  assert.deepEqual(classifyPriorAttempts([failed, shadow]), { kind: 'unresolved', syncLogId: 'row-failed' })
})

test('EVERY shadow occupies, whatever its reason and whenever it was made; with several, the EARLIEST is named whatever order they were read in', () => {
  const shadow = (id: string, createdAt?: Date) => ({ id, status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, settlementBasis: 'HELD_SHADOW', ...(createdAt ? { createdAt } : {}) })
  const early = shadow('early', new Date('2026-12-01T00:00:00Z'))
  const late = shadow('late', new Date('2026-12-20T00:00:00Z'))
  assert.deepEqual(classifyPriorAttempts([late, early]), { kind: 'held_shadow', syncLogId: 'early' })
  assert.deepEqual(classifyPriorAttempts([early, late]), { kind: 'held_shadow', syncLogId: 'early' })
})

test('the primitive refuses over a prior shadow however the clock stands: legacy, and live with the live-from instant already past (shadow made after it, no grant yet)', async () => {
  const { HeldShadowOccupiedError, createAccountingSyncLogRow: create } = await import('@/lib/domain/accounting/sync-log-row')
  const liveEnv = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', XERO_WRITE_ALLOWED_TENANT: '4f7f0c6e-1111-4222-8333-944455556666', XERO_WRITES_LIVE_FROM: '2020-01-01T00:00:00Z' }
  await withEnv({}, async () => {
    await assert.rejects(() => create(recordingClient().client as never, row() as never, { priorShadowSyncLogId: 'row-shadow' }), (e: unknown) => e instanceof HeldShadowOccupiedError)
  })
  await withEnv(liveEnv, async () => {
    await assert.rejects(() => create(recordingClient().client as never, row() as never, { priorShadowSyncLogId: 'row-shadow' }), (e: unknown) => e instanceof HeldShadowOccupiedError && e.verdict === 'live')
  })
})

test('SUBJECT-LEVEL OCCUPANCY: a document-creating type asks for a shadow of ANY content for the subject (an edited order has a new payload key and digest); other types still match by digest and key', async () => {
  const { HeldShadowOccupiedError, createAccountingSyncLogRow: create } = await import('@/lib/domain/accounting/sync-log-row')
  await withEnv({}, async () => {
    for (const [type, referenceType] of [['SALES_INVOICE', 'SalesOrder'], ['PURCHASE_INVOICE', 'PurchaseInvoice'], ['CREDIT_NOTE', 'SalesOrderRefund'], ['PURCHASE_CREDIT_NOTE', 'SupplierCreditNote']] as const) {
      const { client, recorded } = recordingClient({ durableShadow: true })
      await assert.rejects(
        () => create(client as never, row({ type, referenceType, referenceId: 'x-1', payload: { date: '2026-06-01', _idempotencyKey: 'sales-invoice:x-1:EDITED-HASH', amount: 99 } }) as never),
        (error: unknown) => error instanceof HeldShadowOccupiedError, type,
      )
      assert.equal(recorded.creates.length, 0, `${type}: nothing written`)
      assert.equal(recorded.durableSql.length, 1)
      assert.ok(!/payload_digest/.test(recorded.durableSql[0]!), `${type}: the question names no payload digest`)
      assert.ok(!/keyDigest/.test(recorded.durableSql[0]!), `${type}: and no key`)
    }
    // Control: a non-document type keeps the content-and-key identity.
    const { client, recorded } = recordingClient()
    await create(client as never, row({ type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'x-2', payload: { paymentId: 'p', paymentDate: '2026-06-01', _idempotencyKey: 'k' } }) as never)
    assert.ok(/payload_digest/.test(recorded.durableSql[0]!) && /keyDigest/.test(recorded.durableSql[0]!))
    // Control: the same edited invoice with no shadow behind it is created.
    const control = recordingClient()
    assert.ok((await create(control.client as never, row({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'x-3' }) as never)).row)
  })
})

test('the durable question carries no clock and no reason filter; subject-level asks for the sync type', async () => {
  const { createAccountingSyncLogRow: create } = await import('@/lib/domain/accounting/sync-log-row')
  const liveEnv = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT, [PRODUCER_CUTOFF_ENV.xero]: '2020-01-01T00:00:00Z' }
  await withEnv(liveEnv, async () => {
    const { client, recorded } = recordingClient()
    await create(client as never, row({ type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'c-1', payload: { paymentId: 'p', paymentDate: '2026-06-01' } }) as never)
    assert.ok(!/first_produced_at </.test(recorded.durableSql[0]!) && !/reason IN/.test(recorded.durableSql[0]!))
    assert.ok(!/summary ->> 'type'/.test(recorded.durableSql[0]!), 'content-and-key identity needs no type term')
    const doc = recordingClient()
    await create(doc.client as never, row({ type: 'PURCHASE_INVOICE', referenceType: 'PurchaseInvoice', referenceId: 'c-2' }) as never)
    assert.ok(/summary ->> 'type'/.test(doc.recorded.durableSql[0]!), 'subject-level: the type is compared')
  })
})

test('production never skips the durable read: a client that cannot be asked THROWS unless a test run has opted in to structural doubles', async () => {
  const primitive = await import('@/lib/domain/accounting/sync-log-row')
  const noQuery = { accountingSyncLog: { create: async () => ({ id: 'x' }) }, accountingPostingRefusal: { findUnique: async () => null }, $executeRaw: async () => 1 }
  const saved = process.env.IMS_TEST_STRUCTURAL_DOUBLES
  await withEnv({}, async () => {
    try {
      process.env.IMS_TEST_STRUCTURAL_DOUBLES = '1'
      // The posting-suppression read needs $queryRaw-free doubles to get this far; the durable read is then skipped explicitly.
      const skipped = await primitive.createAccountingSyncLogRow({ ...noQuery, $queryRaw: undefined } as never, row() as never).catch((e: unknown) => e)
      assert.ok(!(skipped instanceof Error && /findShadowOfWork needs a client/.test(skipped.message)), 'test opt-in skips')
      delete process.env.IMS_TEST_STRUCTURAL_DOUBLES
      const thrown = await primitive.createAccountingSyncLogRow({ ...noQuery, $queryRaw: undefined } as never, row() as never).catch((e: unknown) => e)
      assert.ok(thrown instanceof Error, 'production path: refuses rather than skipping')
    } finally {
      if (saved === undefined) delete process.env.IMS_TEST_STRUCTURAL_DOUBLES; else process.env.IMS_TEST_STRUCTURAL_DOUBLES = saved
    }
  })
})

test('a shadowed INVOICE_PAYMENT carries its non-secret payment id in the shadow summary; other types do not', async () => {
  const { shadowSummary } = await import('@/lib/domain/accounting/sync-log-row')
  assert.deepEqual(shadowSummary({ type: 'INVOICE_PAYMENT', connector: 'xero', payload: { paymentId: 'pay-1', amount: 5 } } as never), { type: 'INVOICE_PAYMENT', connector: 'xero', paymentId: 'pay-1' })
  assert.deepEqual(shadowSummary({ type: 'INVOICE_PAYMENT', connector: 'xero', payload: {} } as never), { type: 'INVOICE_PAYMENT', connector: 'xero' })
  assert.deepEqual(shadowSummary({ type: 'PURCHASE_INVOICE', connector: 'xero', payload: { paymentId: 'pay-1' } } as never), { type: 'PURCHASE_INVOICE', connector: 'xero' })
})

// ---- o3d-tqwjt: a payload that says its document date is unknown may only ever be a SHADOW ----
const UPDATE_LIVE_ENV = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT, [PRODUCER_CUTOFF_ENV.xero]: '2026-01-01T00:00:00Z' }
const updateRow = (payload: Record<string, unknown>) => row({ type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: 'so-1', payload: { _idempotencyKey: 'k-u', ...payload } })

test('o3d-tqwjt: today\'s map (Xeroom owns sales.invoice-update): a dateUnknown update is recorded as a shadow, nothing queued', async () => {
  await withEnv(UPDATE_LIVE_ENV, async () => {
    const { client, recorded } = recordingClient()
    const result = await createAccountingSyncLogRow(client as never, updateRow({ date: '2026-07-01', dateUnknown: true }) as never)
    assert.ok(result.shadowed)
    assert.equal(recorded.creates[0]!.status, 'CANCELLED')
  })
})

test('o3d-tqwjt: a SIMULATED WRITER-MAP CHANGE giving IMS sales.invoice-update: the dateUnknown update is REFUSED with a visible reason, never queued with today\'s date; a dated update still goes live', async () => {
  const { WRITER_OWNERSHIP_MAP } = await import('@/lib/security/writer-ownership-map')
  const { DateUnknownPayloadNotShadowedError } = await import('@/lib/domain/accounting/sync-log-row')
  const target = (WRITER_OWNERSHIP_MAP as unknown as Array<{ destination: string; operation: string; owners: Record<string, string>; step: string }>).find((r) => r.destination === 'xero' && r.operation === 'sales.invoice-update')!
  const saved = { owners: { ...target.owners }, step: target.step }
  target.owners.P2 = 'IMS'
  target.step = 'xero'
  try {
    await withEnv({ ...UPDATE_LIVE_ENV, [PRODUCER_CUTOFF_ENV.xero]: '2026-01-01T00:00:00Z' }, async () => {
      const dated = recordingClient()
      const ok = await createAccountingSyncLogRow(dated.client as never, updateRow({ date: '2026-07-01' }) as never)
      assert.ok(ok.row, 'CONTROL: with the map changed a dated update is LIVE')
      const unknown = recordingClient()
      await assert.rejects(
        () => createAccountingSyncLogRow(unknown.client as never, updateRow({ date: '2026-07-01', dateUnknown: true }) as never),
        (error: unknown) => error instanceof DateUnknownPayloadNotShadowedError && /document date is unknown/.test(error.message) && error.verdict === 'live',
      )
      assert.equal(unknown.recorded.creates.length, 0, 'nothing was written')
    })
  } finally {
    target.owners = saved.owners
    target.step = saved.step
  }
})

test('o3d-tqwjt: with the hold NOT enforced (legacy sends), a dateUnknown update is refused too', async () => {
  const { DateUnknownPayloadNotShadowedError } = await import('@/lib/domain/accounting/sync-log-row')
  await withEnv({}, async () => {
    const { client, recorded } = recordingClient()
    await assert.rejects(() => createAccountingSyncLogRow(client as never, updateRow({ date: '2026-07-01', dateUnknown: true }) as never), DateUnknownPayloadNotShadowedError)
    assert.equal(recorded.creates.length, 0)
  })
})

test('SUBJECT-LEVEL OCCUPANCY ON THE SYNC ROW: when the durable record of a shadow was never written, a later EDITED document (new payload-hashed key) is still refused over the shadow ROW; a control with no shadow row is created', async () => {
  const { HeldShadowOccupiedError, createAccountingSyncLogRow: create } = await import('@/lib/domain/accounting/sync-log-row')
  await withEnv({}, async () => {
    for (const [type, referenceType] of [['SALES_INVOICE', 'SalesOrder'], ['PURCHASE_INVOICE', 'PurchaseInvoice'], ['CREDIT_NOTE', 'SalesOrderRefund'], ['PURCHASE_CREDIT_NOTE', 'SupplierCreditNote']] as const) {
      // durableShadow false: the best-effort record is not there; only the shadow row stands.
      const { client, recorded } = recordingClient({ durableShadow: false, shadowRow: true })
      await assert.rejects(
        () => create(client as never, row({ type, referenceType, referenceId: 'x-9', payload: { date: '2026-06-01', _idempotencyKey: `${type}:x-9:EDITED-HASH`, amount: 99 } }) as never),
        (error: unknown) => error instanceof HeldShadowOccupiedError && error.priorShadowSyncLogId === 'row-shadow', type,
      )
      assert.equal(recorded.creates.length, 0, `${type}: nothing written`)
      const where = JSON.stringify(recorded.rowQueries[0])
      assert.ok(where.includes('"HELD_SHADOW"') && where.includes('"x-9"') && !where.includes('EDITED-HASH'), `${type}: the question is about the subject, not the key (${where})`)
    }
    // Control: no shadow row, same call, is created; and a type that is not document-creating never asks the sync log.
    const control = recordingClient({ shadowRow: false })
    assert.ok((await create(control.client as never, row({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'x-10' }) as never)).row)
    const payment = recordingClient({ shadowRow: true })
    assert.ok((await create(payment.client as never, row({ type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'x-11', payload: { paymentId: 'p', paymentDate: '2026-06-01', _idempotencyKey: 'k' } }) as never)).row)
    assert.equal(payment.recorded.rowQueries.length, 0)
  })
})

test('a client that cannot read the sync log THROWS for a document-creating type in production (could not ask is never none recorded)', async () => {
  const primitive = await import('@/lib/domain/accounting/sync-log-row')
  const saved = process.env.IMS_TEST_STRUCTURAL_DOUBLES
  await withEnv({}, async () => {
    try {
      delete process.env.IMS_TEST_STRUCTURAL_DOUBLES
      const { client } = recordingClient()
      delete (client.accountingSyncLog as { findFirst?: unknown }).findFirst
      await assert.rejects(() => primitive.createAccountingSyncLogRow(client as never, row({ type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'x-12' }) as never), /can read accountingSyncLog/)
    } finally {
      if (saved === undefined) delete process.env.IMS_TEST_STRUCTURAL_DOUBLES; else process.env.IMS_TEST_STRUCTURAL_DOUBLES = saved
    }
  })
})
