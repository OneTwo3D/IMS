import test from 'node:test'
import assert from 'node:assert/strict'

import {
  dailyBatchDateKey,
  dailyBatchReferenceWhere,
  findSalesOrderDeleteBlocker,
} from '@/lib/domain/sales/order-delete-guard'
import { ledgerStanding, type LedgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { shadowEvidenceFake, type FakeShadowRecord } from './helpers/shadow-evidence-fake'
import { ROUND_2_SHAPE, unconditionalMoneySentences, unlicensedHistoryClaims } from './helpers/unconditional-instruction'
import {
  matchesWhere as matches,
  shoppingSyncLogFake,
  type ShoppingSyncLogRow,
  type WhereNode,
} from './helpers/shopping-sync-log-fake'

type SyncLogRow = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  /** Post evidence. Present once the document exists in the ledger, regardless of status. */
  externalTransactionId?: string | null
  /** o3d-anu8: NULL = the connector's own writeback; 'OPERATOR_ASSERTION' = a human's claim. */
  settlementBasis?: string | null
  /** o3d-1e7sl: the canceller's pre-call proof. `null` = not flagged (the database's reading of a missing column). */
  abandonedBeforeRemoteCall?: boolean | null
}

/**
 * o3d-272i: the `where` evaluator and the shopping_sync_logs delegate moved to
 * tests/helpers/shopping-sync-log-fake.ts, so this guard and the store-rebind guard are tested
 * against ONE reading of a Prisma predicate — the same reason the predicate itself is now defined
 * once. It is still deliberately strict: an unsupported operator throws rather than matching.
 */

function makeTx(seed: {
  pushLink?: {
    state: string
    externalOrderId: string | null
    externalOrderNumber: string | null
    /** o3d-92fu: REMOTE attempts. Defaults to 0/null so every pre-existing case is unchanged. */
    attempts?: number
    dispatchedCallFloor?: number
    pushedAt?: Date | null
  } | null
  /**
   * Shipment ids, or full rows when the test cares about Group B staging (o3d-0qoo) or about the
   * committed-shipment blocker (o3d-2y1c). A bare id means "a never-journalled PENDING draft",
   * which is what every pre-existing test assumes and is also the column's schema default.
   */
  shipments?: Array<string | {
    id: string
    status?: string
    shipmentJournalDate?: Date | null
    shipmentJournalBatchRef?: string | null
  }>
  syncLogs?: SyncLogRow[]
  /** Durable external-document markers on the order itself — these survive log retention. */
  order?: { accountingInvoiceId?: string | null; invoicedAt?: Date | null; paidAt?: Date | null }
  /** Independent WMS evidence: a status snapshot can exist with no push link. */
  wmsSnapshot?: {
    connectorLabel: string
    externalOrderNumber: string
    externalOrderId: string
    statusLabel: string
    lastError?: string | null
  } | null
  /**
   * Rows in `shopping_sync_logs` for this order. o3d-272i: the guard now reads the SHARED
   * `unresolvedWcOrderRowWhere()` predicate and reports a blocker PER FAMILY, so the fixture is a
   * table of rows and the fake actually EVALUATES the predicate against them.
   *
   * The predecessor of this fixture was `parkedRefund: { id } | null` served by a `findFirst` that
   * ignored its `where` entirely. That made every assertion about the park blocker a statement about
   * the fixture rather than about the predicate: the guard could have asked for anything at all —
   * including the old copy with no `recordKind`, which is the defect o3d-272i exists to remove — and
   * the test would have passed unchanged.
   */
  shoppingSyncLogs?: ShoppingSyncLogRow[]
  /** Durable shadow records (outbound_shadow_writes) that outlive the sync row. Default none. */
  shadows?: FakeShadowRecord[]
  /** The id of the webshop checkout that made the order, where one did. */
  checkout?: string
}) {
  return {
    $queryRaw: shadowEvidenceFake(seed.shadows ?? []).queryRaw,
    wmsOrderStatusSnapshot: { findUnique: async () => seed.wmsSnapshot ?? null },
    shoppingSyncLog: shoppingSyncLogFake(seed.shoppingSyncLogs ?? []),
    salesOrder: {
      findUnique: async () => ({
        accountingInvoiceId: seed.order?.accountingInvoiceId ?? null,
        invoicedAt: seed.order?.invoicedAt ?? null,
        paidAt: seed.order?.paidAt ?? null,
      }),
    },
    wmsOrderPushLink: {
      findUnique: async () => (seed.pushLink ? { attempts: 0, dispatchedCallFloor: 0, pushedAt: null, ...seed.pushLink } : null),
    },
    shipment: {
      // `status` is served because the guard now SELECTS it (o3d-2y1c). It defaults to PENDING —
      // the schema default, and the status at which a shipment is still only a draft — so a
      // fixture has to say COMMITTED explicitly for the committed-shipment blocker to fire.
      findMany: async () => (seed.shipments ?? []).map((shipment) => (
        typeof shipment === 'string'
          ? { id: shipment, status: 'PENDING', shipmentJournalDate: null, shipmentJournalBatchRef: null }
          : { status: 'PENDING', shipmentJournalDate: null, shipmentJournalBatchRef: null, ...shipment }
      )),
    },
    cartCheckout: { findUnique: async () => (seed.checkout ? { id: seed.checkout } : null) },
    accountingSyncLog: {
      findFirst: async ({ where }: { where: WhereNode }) =>
        (seed.syncLogs ?? []).find((row) => matches(row, where)) ?? null,
      findMany: async ({ where }: { where: WhereNode }) =>
        (seed.syncLogs ?? []).filter((row) => matches(row, where)),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

const STAMPS = {
  revenueDeferredDate: null,
  inventoryAllocatedDate: null,
  revenueDeferredBatchRef: null,
  inventoryAllocatedBatchRef: null,
  // o3d-i0o6 r2: the A2 journal id. Null here, i.e. "this order names no A2 journal", so every
  // pre-existing case below is unchanged and the new lookup contributes nothing to them.
  allocationBatchSyncLogId: null,
  // o3d-i0o6 r3: and no recorded pass history, for the same reason.
  allocationBatchPasses: null,
}
const A2_STAGED_AT = new Date('2026-07-20T23:15:00.000Z')
/** o3d-0qoo: stamped just after midnight by a run whose batch was keyed on the previous day. */
const PAST_MIDNIGHT = new Date('2026-07-21T00:04:00.000Z')

function syncLog(overrides: Partial<SyncLogRow>): SyncLogRow {
  return {
    id: 'log-1',
    connector: 'xero',
    type: 'SALES_INVOICE',
    status: 'PENDING',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    externalTransactionId: null,
    settlementBasis: null,
    // o3d-1e7sl: EXPLICIT null, because the evaluator reads an absent key as `undefined` and `undefined !== null`
    // - so a fixture that omitted it matched none of the `IS NULL` arms the real database matches, and every
    // "a retired row does not block" test below was true of the double and false of the system.
    abandonedBeforeRemoteCall: null,
    ...overrides,
  }
}

test('dailyBatchDateKey maps a stage stamp to the batch UTC date, and null through', () => {
  assert.equal(dailyBatchDateKey(A2_STAGED_AT), '2026-07-20')
  assert.equal(dailyBatchDateKey('2026-07-20T23:15:00.000Z'), '2026-07-20')
  assert.equal(dailyBatchDateKey(null), null)
  assert.equal(dailyBatchDateKey(new Date('not a date')), null)
})

test('dailyBatchReferenceWhere matches both the bare and digest-suffixed referenceId shapes', () => {
  const where = dailyBatchReferenceWhere('A2', A2_STAGED_AT)
  assert.ok(where)
  // A bare `<group>-<date>` (no digest) is also matched; Xero appends an 8-hex entity digest.
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-20' }), where as WhereNode), true)
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-20-1a2b3c4d' }), where as WhereNode), true)
  // A different day's batch must not match.
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-21' }), where as WhereNode), false)
  assert.equal(dailyBatchReferenceWhere('A2', null), null)
})

test('o3d-0qoo: a persisted reference is matched in ADDITION to the derived shapes', () => {
  // The union is deliberate. This guard refuses an irreversible delete, so it must never match
  // a smaller set than it did before the column existed — a persisted reference that somehow
  // disagreed with the real log would otherwise open exactly the hole it was added to close.
  const where = dailyBatchReferenceWhere('A2', PAST_MIDNIGHT, 'A2-2026-07-20-1a2b3c4d') as WhereNode
  assert.ok(where)
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-20-1a2b3c4d' }), where), true)
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-21' }), where), true)
  // Neither the stored identity nor the stamp's own day — still no match.
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-19' }), where), false)
  // A reference with no stamp at all is enough on its own.
  const refOnly = dailyBatchReferenceWhere('A2', null, 'A2-2026-07-20-1a2b3c4d') as WhereNode
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-20-1a2b3c4d' }), refOnly), true)
  assert.equal(matches(syncLog({ referenceId: 'A2-2026-07-20' }), refOnly), false)
  assert.equal(dailyBatchReferenceWhere('A2', null, null), null)
})

test('an order with no external documents is deletable', async () => {
  const blocker = await findSalesOrderDeleteBlocker(makeTx({}), 'order-1', STAMPS)
  assert.equal(blocker, null)
})

test('an order made by a webshop checkout is not deletable, and a posted invoice is told first', async () => {
  const made = await findSalesOrderDeleteBlocker(makeTx({ checkout: 'co-1' }), 'order-1', STAMPS)
  assert.equal(made?.code, 'webshop_checkout_order')
  assert.match(made!.message, /Cancel it instead\.$/)
  const posted = await findSalesOrderDeleteBlocker(makeTx({ checkout: 'co-1', order: { accountingInvoiceId: 'xi-1' } }), 'order-1', STAMPS)
  assert.equal(posted?.code, 'accounting_document_exists')
})

test('a WMS push link — even a pre-push PENDING_CREATE claim — blocks the delete', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'PENDING_CREATE', externalOrderId: null, externalOrderNumber: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  assert.match(blocker!.message, /warehouse management system/i)
})

test('o3d-92fu: a VALIDATION_FAILED link with NO remote attempts does NOT block the delete', async () => {
  // The push sweep writes this disposition BEFORE it claims anything and BEFORE it calls the
  // connector — buildPushInput threw on local data, so pushOrder was never invoked and no
  // remote side effect is possible. Blocking on it made a purely local data error (a line with
  // no SKU) an unrecoverable, permanently undeletable order.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'VALIDATION_FAILED', externalOrderId: null, externalOrderNumber: null, dispatchedCallFloor: 0, pushedAt: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

test('o3d-92fu: a VALIDATION_FAILED link that ALREADY spent remote attempts still blocks', async () => {
  // The state alone is not the licence. A link can reach VALIDATION_FAILED having pushed and
  // failed remotely first and only later stopped building; those calls are exactly as ambiguous
  // as any other dead letter, and the refusal must say so rather than citing the state.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'VALIDATION_FAILED', externalOrderId: null, externalOrderNumber: null, dispatchedCallFloor: 3, pushedAt: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  assert.match(blocker!.message, /3 create call\(s\) to the warehouse may already have been dispatched/)
})

test('o3d-2k5r: a VALIDATION_FAILED link with a pushedAt STAMP blocks, even at attempts 0', async () => {
  // The condition that protects a RELEASED link, and the one nothing was asserting: the release
  // pass resets attempts and nulls the external id on a link whose WMS order really was created,
  // so `pushedAt` is the sole surviving discriminator. Dropping it from the predicate — reading
  // it as always-null — hands the deleter an order the warehouse holds.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: {
        state: 'VALIDATION_FAILED', externalOrderId: null, externalOrderNumber: null,
        attempts: 0, pushedAt: new Date('2026-08-01T10:00:00.000Z'),
      },
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  // And it must not cite the attempts counter, which here reads 0 and argues for the delete.
  assert.match(blocker!.message, /a push to the warehouse is recorded against it/)
  assert.doesNotMatch(blocker!.message, /0 push attempt/)
})

test('o3d-2k5r: a VALIDATION_FAILED link converted from a CLAIM (floor 1) blocks', async () => {
  // The critical case. claimForCreate writes PENDING_CREATE at the schema default of attempts 0
  // BEFORE the remote call; the increment lives in a catch that a process kill never reaches. The
  // disposition write is what marks such a converted claim ambiguous, and this is the guard reading
  // that mark rather than the silence it replaced.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'VALIDATION_FAILED', externalOrderId: null, externalOrderNumber: null, dispatchedCallFloor: 1, pushedAt: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  assert.match(blocker!.message, /may already have reached the warehouse management system/)
})

test('o3d-2k5r: provesNoRemoteWmsCall — an ABSENT link is the ONLY unconditional proof', async () => {
  const { provesNoRemoteWmsCall } = await import('@/lib/domain/wms/order-push-sweep')
  const clean = { state: 'VALIDATION_FAILED', dispatchedCallFloor: 0, pushedAt: null, externalOrderId: null }

  // No link at all: nothing was ever claimed, so nothing was ever called.
  assert.equal(provesNoRemoteWmsCall(null), true)
  // A disposition the pre-call path CREATED is the single exception.
  assert.equal(provesNoRemoteWmsCall(clean), true)
  // A bare claim is NOT proof — it is written immediately before the remote call.
  assert.equal(provesNoRemoteWmsCall({ ...clean, state: 'PENDING_CREATE' }), false)
  // Nor is a dead letter, which has exactly the same three columns as the clean case.
  assert.equal(provesNoRemoteWmsCall({ ...clean, state: 'DEAD_LETTER' }), false)
  // ATTEMPTS is the conjunct that decides real rows: every conversion of a pre-existing link
  // raises it to at least AMBIGUOUS_DISPATCHED_CALL_FLOOR, which is the whole mechanism by which "a claim was
  // taken and we never learned the outcome" stops reading as proof.
  assert.equal(provesNoRemoteWmsCall({ ...clean, dispatchedCallFloor: 1 }), false)

  // o3d-2k5r r2. The other two are NOT "load-bearing on their own" for THIS reader, and the
  // comment that said so was wrong. No writer in order-push-sweep.ts can produce a
  // VALIDATION_FAILED link carrying a pushedAt or an externalOrderId AT ATTEMPTS 0: the create
  // branch of recordValidationFailure mints all three columns together from
  // NO_REMOTE_WMS_CALL_COLUMNS, and every conversion path raises dispatchedCallFloor first. So these two
  // assertions pin FAIL-CLOSED behaviour against a shape this file cannot currently produce —
  // a row written by a future path, a migration, or a hand-edit — and they are kept for exactly
  // that. They are not the justification for the conjuncts existing.
  assert.equal(provesNoRemoteWmsCall({ ...clean, pushedAt: new Date() }), false)
  assert.equal(provesNoRemoteWmsCall({ ...clean, externalOrderId: 'wms-1' }), false)
})

test('o3d-2k5r r3: the three predicates are ONE LADDER — an order exists, may exist, or provably never did', async () => {
  // The r2 version of this test asserted the opposite of the middle rung: that spent dispatchedCallFloor
  // alone do NOT block a re-queue, because a re-queue is "bounded and reversible". It is bounded;
  // a second physical fulfilment is not reversible. That is the finding, and this is the rule
  // that replaced it.
  const { wmsOrderMayExist, wmsCreateOutcomeIsAmbiguous, provesNoRemoteWmsCall } = await import('@/lib/domain/wms/order-push-sweep')

  const spent = { state: 'VALIDATION_FAILED', dispatchedCallFloor: 1, pushedAt: null, externalOrderId: null }
  const clean = { ...spent, dispatchedCallFloor: 0 }
  const withId = { ...spent, externalOrderId: 'wms-1' }
  const withStamp = { ...spent, pushedAt: new Date() }

  // TOP RUNG — an id or a push stamp RECORDS a warehouse order. Nothing may re-open a create, and
  // the delete guard will not erase the last local reference to it.
  assert.equal(wmsOrderMayExist(withId), true)
  assert.equal(provesNoRemoteWmsCall(withId), false)
  assert.equal(wmsOrderMayExist(withStamp), true)
  assert.equal(provesNoRemoteWmsCall(withStamp), false)
  // ...and such a link is NOT reported as merely ambiguous: a probe would change nothing, and
  // offering one would invite a re-queue on a FOUND that was never in doubt.
  assert.equal(wmsCreateOutcomeIsAmbiguous(withId), false)
  assert.equal(wmsCreateOutcomeIsAmbiguous(withStamp), false)

  // MIDDLE RUNG — no record of an order, but a call MAY have been dispatched. This is what
  // recordValidationFailure mints when it converts an expired claim. A re-queue here needs the
  // warehouse's own word (probeOrderPresence === 'MISSING'); it is not this rule's to grant.
  assert.equal(wmsOrderMayExist(spent), false)
  assert.equal(wmsCreateOutcomeIsAmbiguous(spent), true)
  assert.equal(provesNoRemoteWmsCall(spent), false)

  // BOTTOM RUNG — the disposition minted from an ABSENT link. The only shape re-queued on IMS's
  // own authority, and the only one the hard delete may let go of.
  assert.equal(wmsCreateOutcomeIsAmbiguous(clean), false)
  assert.equal(provesNoRemoteWmsCall(clean), true)
})

test('o3d-92fu: a VALIDATION_FAILED link carrying an external id blocks, and the REFUSAL NAMES THE ORDER', async () => {
  // o3d-2k5r r2: attempts 1, not 0. The attempts-0 variant this used to assert is a row no
  // writer in order-push-sweep.ts can produce (every conversion raises attempts first), so the
  // test proved the guard held for a shape it will never meet. At attempts 1 the row is the one
  // production actually makes — a converted claim whose payload later stopped building — and
  // the assertion that still bites is the EVIDENCE the message cites: naming the count instead
  // of the id printed "0 push attempt(s) may already have been dispatched" for a link carrying
  // a real warehouse order, a refusal whose own stated reason argued for the delete.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'VALIDATION_FAILED', externalOrderId: 'wms-77', externalOrderNumber: 'WN-77', dispatchedCallFloor: 1, pushedAt: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  assert.match(blocker!.message, /WN-77/)
})

test('a SYNCED WMS link names the external order in the refusal', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'SYNCED', externalOrderId: 'wms-9', externalOrderNumber: 'WN-9' } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link')
  assert.match(blocker!.message, /WN-9/)
})

test('a queued (PENDING) invoice blocks the delete — the worker has not posted yet, but will', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'PENDING' })] }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /SALES_INVOICE, PENDING/)
})

test('an in-flight (PROCESSING) and an already-posted (SYNCED) invoice both block', async () => {
  for (const status of ['PROCESSING', 'SYNCED']) {
    const blocker = await findSalesOrderDeleteBlocker(
      makeTx({ syncLogs: [syncLog({ status })] }),
      'order-1',
      STAMPS,
    )
    assert.equal(blocker?.code, 'accounting_sync_live', status)
  }
})

test('a CANCELLED sync row that PROVED it was never sent does not block - the orphan sweep stamped it pre-call', async () => {
  // o3d-1e7sl (G1): this test used to read "a CANCELLED sync row does not block - it was deliberately
  // retired" over a row with NO proof at all. A cancellation is not evidence of anything; only the row that
  // carries its own pre-call proof (abandonedBeforeRemoteCall, written in the same UPDATE as the status by
  // the orphan sweep, the BILL_PAYMENT supersession and the never-claimed sale-cancel sweep) stops blocking.
  const row = syncLog({ status: 'CANCELLED', abandonedBeforeRemoteCall: true })
  assert.equal(ledgerStanding(row as never), 'PROVEN_NOT_POSTED', 'precondition: this row is the proven shape')
  const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', STAMPS)
  assert.equal(blocker, null)
})

test('a FAILED sync row DOES block — it is not proof nothing was posted (o3d-ju8t)', async () => {
  // This test previously asserted the opposite. The accounting processors make the remote call
  // BEFORE persisting SYNCED and the externalTransactionId, and an exception in that persistence
  // window is caught and can later terminalise the row as FAILED — with a real document sitting
  // in the ledger. So FAILED spans "rejected before any remote mutation" and "document exists,
  // writeback failed", and nothing durable tells them apart. Permitting an irreversible delete on
  // that basis reads absence of a success marker as a positive fact about the external system.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'FAILED' })] }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /does not prove nothing was posted/)
  assert.match(blocker!.message, /may exist in the ledger/)
})

test('a live sync row for a DIFFERENT order does not block', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ referenceId: 'order-2' })] }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

test('a live sync row keyed to one of the order\'s shipments blocks', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: ['ship-1'],
      syncLogs: [syncLog({ type: 'COGS_JOURNAL', referenceType: 'Shipment', referenceId: 'ship-1', status: 'SYNCED' })],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'accounting_sync_live')
})

test('a POSTED A2 batch blocks even though the batch is DailyBatch-keyed, not order-keyed', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A2 inventory allocation/)
  assert.match(blocker!.message, /A2-2026-07-20-1a2b3c4d/)
})

test('a still-queued A2 batch blocks too — the order value is already inside the journal payload', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'PENDING',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20',
      })],
    }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
})

test('o3d-i0o6 r2: an order whose A2 STAMP was cleared by a declared rewrite is still blocked by the journal it named', async () => {
  // THE SHAPE `resetAllocationAccountingIfStaged` LEAVES BEHIND on its declared path: the stamp and
  // the batch ref are cleared ON PURPOSE, so Group A2 comes back and posts the increment, while the
  // recorded debit and the journal's own id are deliberately KEPT. Both of the guard's previous
  // alternatives are derived from what was cleared, so `dailyBatchReferenceWhere` returned null and
  // the A2 blocker was skipped entirely — a hard delete of an order sitting inside a SYNCED batch
  // journal, taking the only local record of the debit with it.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2-log-1',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    // No stamp, no batch ref — exactly what the rewrite leaves — and the journal id it kept.
    { ...STAMPS, allocationBatchSyncLogId: 'a2-log-1' },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A2 inventory allocation/)
})

test('[o3d-f709] a CANCELLED A2 batch row that CARRIES THE JOURNAL ID still blocks', async () => {
  // THE ROUND-1 HIGH, IN ITS SECOND COPY. This query's status set was its ONLY test and sat at the
  // top level of the `where` — an AND with the type and reference clauses, not an OR with the post
  // evidence the document query beside it uses. So this exact row matched nothing and the blocker
  // silently disappeared, while the journal it names sits in a real ledger.
  //
  // The shape is what a switched-off connector leaves behind: a posted row is put BACK to PENDING
  // when follow-up work fails (KEEPING its external id), and cancelOrphanedRowsUnderLock then
  // matches `status = 'PENDING'` with no type filter and retires it to CANCELLED without clearing
  // that id.
  const row = syncLog({
    id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'CANCELLED',
    referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20',
    externalTransactionId: 'XJOURNAL-42',
  })
  // Asserted, not assumed: a fixture that quietly lost its id would make this test vacuous, which
  // is precisely how the sibling defect in the PO attribution suite stayed green.
  assert.equal(row.status, 'CANCELLED')
  assert.equal(row.externalTransactionId, 'XJOURNAL-42')

  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [row] }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A2 inventory allocation/)
})

test('o3d-i0o6 r2: and it is a lookup, not a blanket refusal — a retired A2 journal still lets the order go', async () => {
  // The control. The id is present and names a row that is CANCELLED AND PROVED PRE-CALL (o3d-1e7sl: a bare
  // cancellation proves nothing, so the row carries the orphan sweep's stamp), which is not a live claim on
  // this order's value, so nothing is blocked. Without this the test above would pass for an order
  // that merely carries an id.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2-log-1',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'CANCELLED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-07-20-1a2b3c4d',
        abandonedBeforeRemoteCall: true,
      })],
    }),
    'order-1',
    { ...STAMPS, allocationBatchSyncLogId: 'a2-log-1' },
  )
  assert.equal(blocker, null)
})

test('[o3d-f709] a CANCELLED A2 batch row naming NO journal that PROVED it was pre-call still does not block', async () => {
  // The other half, and the reason the match is "may have reached the ledger" and not "any status": a
  // cancelled batch row carrying its own pre-call proof (the orphan sweep stamps daily-batch rows too) is
  // PROVEN_NOT_POSTED. o3d-1e7sl: the same row WITHOUT the proof now blocks - see the matrix below.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'CANCELLED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20',
        externalTransactionId: null,
        abandonedBeforeRemoteCall: true,
      })],
    }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker, null)
})

/**
 * o3d-i0o6 r3 (Codex round 2, HIGH 4) — THE GUARD REMEMBERS EVERY A2 PASS, NOT THE LAST ONE.
 *
 * An incremental A2 pass OVERWRITES both `inventoryAllocatedBatchRef` and
 * `allocationBatchSyncLogId`, so an order debited £50 under J1 and £5 under J2 carries only J2. Let
 * J2 be cancelled, absent, or never raised at all — a pass whose window total rounds to zero NULLS
 * the id — and r2's two alternatives looked for nothing, while J1 sat SYNCED in the ledger carrying
 * £50 of this order's value. The order was hard-deletable, and the delete takes the only local
 * record of that £50 with it.
 *
 * The pass history answers it, and it is the same evidence the proof uses — not a second predicate
 * that can drift from it. Nothing here reads a cost snapshot, so a connector whose A2 snapshots
 * carry no posted unit cost is covered by exactly the same lookup.
 */
function a2Pass(overrides: { amount?: string; syncLogId?: string | null; batchRef?: string | null } = {}) {
  return {
    amount: overrides.amount ?? '50.0000',
    syncLogId: 'syncLogId' in overrides ? overrides.syncLogId : 'a2-log-1',
    connector: 'xero',
    accountCode: '631',
    batchRef: 'batchRef' in overrides ? overrides.batchRef : null,
    at: null,
  }
}

test('o3d-i0o6 r3: an EARLIER A2 pass still blocks when the latest pass rounded its journal away', async () => {
  // The reachable shape, end to end: pass 1 debited £50 under a SYNCED J1; pass 2 valued the
  // increment at nothing, raised no journal, and NULLED the id and the batch ref beside it.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2-log-1',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    {
      ...STAMPS,
      // Everything the second pass left: its OWN day's stamp and batch ref — that pass raised no
      // journal, so the ref names a batch there is nothing to find under — and a NULL journal id.
      // The derived `A2-<that day>` lookup therefore matches nothing, which is the whole point: the
      // only thing that can still reach the first pass's SYNCED journal is the pass history.
      inventoryAllocatedDate: new Date('2026-07-21T02:00:00.000Z'),
      inventoryAllocatedBatchRef: 'A2-2026-07-21-5e6f7a8b',
      allocationBatchSyncLogId: null,
      allocationBatchPasses: [
        a2Pass({ batchRef: 'A2-2026-07-20-1a2b3c4d' }),
        a2Pass({ amount: '0.0000', syncLogId: null, batchRef: 'A2-2026-07-21-5e6f7a8b' }),
      ],
    },
  )
  assert.equal(blocker?.code, 'daily_batch_staged', 'the £50 journal still holds this order')
  assert.match(blocker!.message, /A2 inventory allocation/)
})

test('o3d-i0o6 r3: an EARLIER A2 pass still blocks when the LATEST journal was cancelled', async () => {
  // Two live-looking alternatives and only one live row. r2 asked about J2 alone, found it
  // CANCELLED, and let the order go while J1 was SYNCED in the ledger.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [
        syncLog({
          id: 'a2-log-1', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
          referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20-1a2b3c4d',
        }),
        syncLog({
          id: 'a2-log-2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'CANCELLED',
          referenceType: 'DailyBatch', referenceId: 'A2-2026-07-21-9f8e7d6c',
        }),
      ],
    }),
    'order-1',
    {
      ...STAMPS,
      allocationBatchSyncLogId: 'a2-log-2',
      allocationBatchPasses: [a2Pass(), a2Pass({ amount: '5.0000', syncLogId: 'a2-log-2' })],
    },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
})

test("o3d-i0o6 r3: an earlier pass's BATCH REFERENCE is an alternative too, for a journal re-created under a new id", async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2-log-recreated',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    {
      ...STAMPS,
      allocationBatchSyncLogId: null,
      allocationBatchPasses: [a2Pass({ syncLogId: 'a2-log-swept', batchRef: 'A2-2026-07-20-1a2b3c4d' })],
    },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
})

test('o3d-i0o6 r3: THE CONTROL — a pass history whose every journal is retired (and proved pre-call) lets the order go', async () => {
  // Without this the three above would pass for an order that merely carries a pass history.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [
        syncLog({
          id: 'a2-log-1', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'CANCELLED',
          referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20-1a2b3c4d',
          abandonedBeforeRemoteCall: true,
        }),
        syncLog({
          id: 'a2-log-2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'CANCELLED',
          referenceType: 'DailyBatch', referenceId: 'A2-2026-07-21-9f8e7d6c',
          abandonedBeforeRemoteCall: true,
        }),
      ],
    }),
    'order-1',
    {
      ...STAMPS,
      allocationBatchSyncLogId: 'a2-log-2',
      allocationBatchPasses: [a2Pass(), a2Pass({ amount: '5.0000', syncLogId: 'a2-log-2' })],
    },
  )
  assert.equal(blocker, null)
})

test('o3d-i0o6 r3: an ILLEGIBLE pass history costs nothing — the latest-pass lookup still runs', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2-log-1', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    { ...STAMPS, allocationBatchSyncLogId: 'a2-log-1', allocationBatchPasses: 'not a list at all' },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
})

test('an A2 stamp with no matching batch log does not block (batch never queued)', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-19',
      })],
    }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker, null)
})

test('a posted A1 revenue-deferral batch blocks on the same DailyBatch-keyed rule', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a1', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A1-2026-07-20-deadbeef',
      })],
    }),
    'order-1',
    { ...STAMPS, revenueDeferredDate: A2_STAGED_AT },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A1 revenue deferral/)
})

test('an A2 batch log of the right date but wrong TYPE does not block', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'b', type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20',
      })],
    }),
    'order-1',
    { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
  )
  assert.equal(blocker, null)
})

// --- o3d-0qoo: batch identity is STORED, not re-derived from the stage stamp --------------
//
// Both daily-sync implementations capture the batch date ONCE at run start and write the stage
// stamps with later new Date() calls, so a run crossing UTC midnight keys the batch on day D
// and stamps its members D+1. Every one of these cases would pass the guard before o3d-0qoo:
// the derived reference names a batch that does not exist, the guard reports no blocker, and an
// order whose value is inside a queued or posted journal is hard-deleted.

test('o3d-0qoo: an A2 batch staged across UTC midnight blocks — Xero digest reference', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20-1a2b3c4d',
      })],
    }),
    'order-1',
    {
      ...STAMPS,
      inventoryAllocatedDate: PAST_MIDNIGHT,
      inventoryAllocatedBatchRef: 'A2-2026-07-20-1a2b3c4d',
    },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A2-2026-07-20-1a2b3c4d/)
})

test('o3d-0qoo: an A1 batch staged across UTC midnight blocks — bare (digest-less) reference', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a1', connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'PENDING',
        referenceType: 'DailyBatch', referenceId: 'A1-2026-07-20',
      })],
    }),
    'order-1',
    { ...STAMPS, revenueDeferredDate: PAST_MIDNIGHT, revenueDeferredBatchRef: 'A1-2026-07-20' },
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /A1 revenue deferral/)
})

test('o3d-0qoo: a Group B shipment batch staged across UTC midnight blocks', async () => {
  // Group B stamps the SHIPMENTS, not the order, and the shipment FK cascades — so deleting the
  // order erases the only local record of what the journal was built from.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      // SHIPPED, because Group B stages a shipment only once it has despatched. That also makes
      // this a ranking check: the batch blocker must outrank the committed-shipment one (o3d-2y1c),
      // since "have finance reverse the batch entry" is the more binding remedy.
      shipments: [{
        id: 'ship-1',
        status: 'SHIPPED',
        shipmentJournalDate: PAST_MIDNIGHT,
        shipmentJournalBatchRef: 'B-2026-07-20-abcd1234',
      }],
      syncLogs: [syncLog({
        id: 'b', type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'B-2026-07-20-abcd1234',
      })],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
  assert.match(blocker!.message, /B shipment revenue\/COGS/)
})

test('o3d-0qoo: a legacy row with no persisted reference still blocks via the derived key', async () => {
  // Pre-migration rows carry no batch reference and will not for as long as they exist, so the
  // derive-from-stamp path has to keep working exactly as it did.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: [{ id: 'ship-1', status: 'SHIPPED', shipmentJournalDate: A2_STAGED_AT, shipmentJournalBatchRef: null }],
      syncLogs: [syncLog({
        id: 'b', type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'B-2026-07-20',
      })],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'daily_batch_staged')
})

test('o3d-0qoo: a persisted reference whose batch log does not exist does NOT block', async () => {
  // Guards against the fix becoming vacuous: matching on identity must still find nothing when
  // there is nothing to find — a batch that produced no journal must not pin the order forever.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-07-19-99999999',
      })],
    }),
    'order-1',
    {
      ...STAMPS,
      inventoryAllocatedDate: PAST_MIDNIGHT,
      inventoryAllocatedBatchRef: 'A2-2026-07-20-1a2b3c4d',
    },
  )
  assert.equal(blocker, null)
})

test('o3d-0qoo: an unjournalled shipment contributes no Group B check', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: ['ship-1'],
      syncLogs: [syncLog({
        id: 'b', type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'B-2026-07-20-abcd1234',
      })],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

// --- o3d-v7sy: evidence that survives log retention ---------------------------

test('an order carrying an accounting invoice id blocks, even with no sync logs left', async () => {
  // Every other check in this guard reads AccountingSyncLog, and purgeExpiredData deletes those
  // rows past the retention window (six months by default). An old order can therefore hold a
  // real invoice in the external ledger, have no retained sync row, and pass every other check —
  // hard-deleted, stranding the document with no IMS order behind it. accountingInvoiceId and
  // invoicedAt live on the order itself and are never purged.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [], order: { accountingInvoiceId: 'INV-2026-0042' } }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_document_exists')
  assert.match(blocker!.message, /INV-2026-0042/)
})

test('invoicedAt alone does NOT block — it is a LOCAL invoice number, not an external post', async () => {
  // generateInvoiceNumber sets invoicedAt when it merely assigns a local invoice number
  // (app/actions/sales.ts ~2680), and that action is available even with accounting sync
  // disabled. Treating it as external-post evidence would make an otherwise deletable order
  // with no payments, no sync logs and no accounting document permanently undeletable.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [], order: { invoicedAt: new Date('2025-01-01T00:00:00.000Z') } }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker, null)
})

test('a POSTED document says it needs a REVERSAL, not a cancel (o3d-v7sy)', async () => {
  // cancelOrderInvoiceSync retires PENDING / FAILED / stale-PROCESSING rows and explicitly
  // leaves SYNCED alone, because a cancel-after-post needs an explicit reversal. Telling an
  // operator to cancel a posted invoice leaves a live receivable against a CANCELLED order.
  const posted = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'SYNCED' })] }),
    'order-1',
    STAMPS,
  )
  assert.equal(posted?.code, 'accounting_sync_live')
  assert.match(posted!.message, /explicit reversal or credit note/)
  assert.match(posted!.message, /does NOT reverse a posted document/)

  // A merely QUEUED document is genuinely retired by cancelling, so that advice stays.
  const queued = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'PENDING' })] }),
    'order-1',
    STAMPS,
  )
  assert.match(queued!.message, /Cancel the order instead/)
})

test('an order with neither marker nor logs is still deletable', async () => {
  const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [] }), 'order-1', STAMPS)
  assert.equal(blocker, null)
})

test('a PENDING row that already carries an external id is treated as POSTED (o3d-v7sy)', async () => {
  // Status is not a proxy for post evidence. Xero reverts an already-posted row to PENDING when
  // follow-up work fails, KEEPING externalTransactionId — and cancelOrderInvoiceSync excludes
  // such rows. Branching on status alone would tell an operator to cancel a document that is
  // already in the ledger, leaving a live receivable against a CANCELLED order.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'PENDING', externalTransactionId: 'INV-999' })] }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /already POSTED as INV-999/)
  assert.match(blocker!.message, /does NOT reverse a posted document/)
  assert.doesNotMatch(blocker!.message, /Cancel the order instead/)
})

test('an in-flight PROCESSING row asks the operator to WAIT, not to cancel (o3d-v7sy)', async () => {
  // A freshly claimed PROCESSING row is deliberately excluded from cancellation — the remote
  // call may be in flight — so promising a cancel retires it is wrong here too.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'PROCESSING' })] }),
    'order-1',
    STAMPS,
  )

  assert.match(blocker!.message, /IN FLIGHT/)
  assert.doesNotMatch(blocker!.message, /Cancel the order instead/)
})


test('a CANCELLED row that still carries an external id BLOCKS (o3d-v7sy)', async () => {
  // The status filter used to run first, so this row was never even selected. Xero can revert a
  // posted row to PENDING when the back-reference fails, keeping the external id, and
  // cancelOrphanedAccountingSyncRows then moves it to CANCELLED without clearing that id. If the
  // back-reference failed there is no accountingInvoiceId either — so nothing would have blocked,
  // and the posted invoice would have been stranded.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [syncLog({ status: 'CANCELLED', externalTransactionId: 'INV-777' })] }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /already POSTED as INV-777/)
})

test('a POSTED row wins over a QUEUED one when both exist (o3d-v7sy)', async () => {
  // findFirst could return whichever row the database happened to yield, so a queued row could
  // mask a posted one and the operator would be told to cancel a document already in the ledger.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [
        syncLog({ id: 'log-queued', status: 'PENDING', type: 'COGS_JOURNAL' }),
        syncLog({ id: 'log-posted', status: 'SYNCED', externalTransactionId: 'INV-888' }),
      ],
    }),
    'order-1',
    STAMPS,
  )

  assert.match(blocker!.message, /already POSTED as INV-888/, 'the most severe remedy wins')
  assert.doesNotMatch(blocker!.message, /Cancel the order instead/)
})

test('a CANCELLED row with NO external id and NO recorded proof BLOCKS (o3d-1e7sl, G1)', async () => {
  // THE REVERSAL OF THIS FILE'S OLDEST ASSUMPTION. This test said "the widened match must not turn every
  // retired row into a blocker" and passed a row with no id and no proof. That row is UNKNOWN: a claimed
  // attempt retired by something that could not see whether the call had already landed (the sale-cancel
  // sweep over a FAILED/PROCESSING row, the post-time retirement). It keeps blocking, like the FAILED row it
  // was before it was cancelled. The rows that stay deletable are the PROVEN ones (test above).
  const row = syncLog({ status: 'CANCELLED' })
  assert.equal(ledgerStanding(row as never), 'UNKNOWN', 'precondition: no id, no basis, no pre-call proof')
  const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', STAMPS)
  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /UNPROVEN/)
  assert.doesNotMatch(blocker!.message, /nothing was posted|never reached/i)
})



test('a WMS status snapshot blocks even with NO push link (o3d-eu0r)', async () => {
  // WmsOrderStatusSnapshot is populated by looking storefront-linked orders up in the WMS, so it
  // can carry a confirmed externalOrderId for an order this IMS never pushed. Its FK is
  // onDelete: Cascade, so deleting would silently erase the only local record that the remote
  // order exists — leaving a live warehouse order nothing in IMS points at.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'WMS-4321',
        externalOrderId: '4321',
        statusLabel: 'Processing',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
  assert.match(blocker!.message, /WMS-4321/)
  assert.match(blocker!.message, /erase the only local record/)
})

test('the snapshot falls back to the external id when it has no order number (o3d-eu0r)', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Acme Fulfilment',
        externalOrderNumber: '',
        externalOrderId: 'sh-99',
        statusLabel: 'Allocated',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.match(blocker!.message, /sh-99/)
})

test('a CONFIRMED-ABSENT snapshot does NOT block (o3d-eu0r)', async () => {
  // order-status-sweep deliberately upserts a placeholder with an EMPTY externalOrderId,
  // statusLabel 'Unknown' and lastError 'Order not found in WMS' when an authoritative lookup
  // finds no order — and again after a lookup error. Nothing ever removes those rows. Treating
  // any snapshot as proof would make a storefront-linked order that never reached the WMS
  // permanently undeletable, while the refusal claimed a remote order exists.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'SO-1',
        externalOrderId: '',
        statusLabel: 'Unknown',
        lastError: 'Order confirmed absent in WMS (presence-probed)',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker, null, 'positive evidence only — an empty externalOrderId proves nothing')
})

test('an in-flight accounting document outranks WMS evidence (o3d-eu0r)', async () => {
  // Several blockers can apply at once, and their remedies are NOT interchangeable. Returning
  // the WMS one first told the operator to cancel while an accounting call was still in flight —
  // which is exactly how a cancelled IMS order ends up with a live invoice in the ledger.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'WMS-1',
        externalOrderId: '1',
        statusLabel: 'Processing',
      },
      syncLogs: [syncLog({ status: 'PROCESSING' })],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /IN FLIGHT/)
})

test('a POSTED accounting document outranks everything else (o3d-eu0r)', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: { state: 'SYNCED', externalOrderId: 'w-1', externalOrderNumber: 'WMS-1' },
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'WMS-1',
        externalOrderId: '1',
        statusLabel: 'Processing',
      },
      order: { accountingInvoiceId: 'INV-1' },
      syncLogs: [syncLog({ status: 'PENDING' })],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_document_exists', 'a finance reversal is the most binding remedy')
})

test('with only WMS evidence, the WMS remedy is still surfaced (o3d-eu0r)', async () => {
  // Ranking must not bury the only applicable blocker.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'WMS-7',
        externalOrderId: '7',
        statusLabel: 'Processing',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
})

test('a snapshot from a FAILED lookup blocks — absence of an id is not absence of an order (o3d-eu0r)', async () => {
  // order-status-sweep writes an empty externalOrderId in two situations: an authoritative
  // not-found, and a lookup that ERRORED. Only the first is safe to delete on. Treating both as
  // proof-free lets a genuine warehouse order be orphaned whenever the lookup merely failed —
  // and nothing ever removes the row, so the wrong answer persists.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'SO-1',
        externalOrderId: '',
        statusLabel: 'Unknown',
        lastError: 'ETIMEDOUT contacting Mintsoft',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
  assert.match(blocker!.message, /did not complete/)
  assert.match(blocker!.message, /ETIMEDOUT/)
})

test('a snapshot with NO error marker at all also fails closed (o3d-eu0r)', async () => {
  // An unrecognised placeholder shape must not be read as "authoritatively absent".
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'SO-1',
        externalOrderId: '',
        statusLabel: 'Unknown',
        lastError: null,
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
  assert.match(blocker!.message, /no result recorded/)
})

test('an AMBIGUOUS lookup snapshot blocks — several orders match, so one may be real (o3d-x9nc)', async () => {
  // The paired half of the sweep change: the sweep now records ambiguity distinctly, and the
  // guard must treat anything that is not the authoritative not-found marker as unresolved.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'SO-1',
        externalOrderId: '',
        statusLabel: 'Unknown',
        lastError: 'WMS lookup ambiguous — several orders match this reference',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
  assert.match(blocker!.message, /did not complete/)
})

test('a LEGACY not-found snapshot DOES block — it never distinguished absent from ambiguous (o3d-eu0r)', async () => {
  // Rows written before the presence probe recorded every null fetch as this literal, ambiguous
  // ones included. Accepting it would keep permitting deletion on a snapshot that cannot support
  // the conclusion. Refreshing is not a safe compatibility mechanism either — the sweep is
  // optional and batch-limited, so it may not have reached this order.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: null,
      wmsSnapshot: {
        connectorLabel: 'Mintsoft',
        externalOrderNumber: 'SO-1',
        externalOrderId: '',
        statusLabel: 'Unknown',
        lastError: 'Order not found in WMS',
      },
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_status_snapshot')
})

test('a PARKED WooCommerce refund blocks the delete, and outranks every other blocker (o3d-7yf)', async () => {
  // A park creates NO SalesOrderRefund, so the caller's `_count.refunds` check cannot see it.
  // Deleting the order cascades its ShoppingOrderLink and orphans the park, stranding a refund
  // whose money has already left the business. It outranks the rest because — unlike a WMS push
  // or queued accounting work — cancelling the order does not resolve it.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: { state: 'SYNCED', externalOrderId: '55', externalOrderNumber: 'WMS-55' },
      shoppingSyncLogs: [{ id: 'log-1', recordKind: 'WC_REFUND_PARK' }],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'parked_refund', 'the park is reported ahead of the WMS link')
  assert.match(blocker!.message, /sync exceptions inbox/)
})

test('no parked refund leaves the other blockers ranked as before (o3d-7yf)', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      pushLink: { state: 'SYNCED', externalOrderId: '55', externalOrderNumber: 'WMS-55' },
      shoppingSyncLogs: [],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'wms_order_push_link')
})

// ---------------------------------------------------------------------------
// o3d-272i — the family the delete guard used to call a refund.
// ---------------------------------------------------------------------------

test('o3d-272i: a HELD SALES INVOICE blocks the delete and is described as one, not as a refund', async () => {
  // THE DEFECT. The guard's predicate was a hand-written copy of the pre-`recordKind` refund-park
  // shape, and a held sales invoice (o3d-k26m.6) writes the same connector, direction, entityType,
  // PENDING and entityId — so it matched, and the operator was told the order had "an unresolved
  // WooCommerce refund parked for review" and sent to the refund recovery inbox, which does not list
  // holds. The SET was right; the SENTENCE was false and the remedy led nowhere.
  //
  // MUTATION ROUTE: point the guard back at one blocker code for the whole set. `held_sales_invoice`
  // is not reported, and the message says "refund" about an invoice again.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ shoppingSyncLogs: [{ id: 'log-hold', recordKind: 'WC_HELD_SALES_INVOICE' }] }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'held_sales_invoice', 'a hold blocks the delete in its own right')
  assert.ok(
    !/\brefund/i.test(blocker!.message),
    `an invoice hold must not be described as a refund: ${blocker!.message}`,
  )
  assert.match(blocker!.message, /invoice/i)
})

test('o3d-272i: a park outranks a hold when the order carries both', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shoppingSyncLogs: [
        { id: 'log-hold', recordKind: 'WC_HELD_SALES_INVOICE' },
        { id: 'log-park', recordKind: 'WC_REFUND_PARK', status: 'FAILED' },
      ],
    }),
    'order-1',
    STAMPS,
  )
  // The money has already left the business for a park; nothing has posted for a hold.
  assert.equal(blocker?.code, 'parked_refund')
})

test('o3d-272i: the guard asks the row what it IS — an unstamped row is not a blocker', async () => {
  // THE BEHAVIOUR THE `recordKind` CLAUSE BUYS, stated where it can fail. Migration
  // 20260822120000 stamps every pre-existing actionable row that names an order, and refuses to let
  // the cutover finish while one is left NULL — so after it there are no unstamped rows, and a row
  // that turns up with no stamp is a family this build has never heard of rather than one of these
  // two.
  //
  // MUTATION ROUTE, AND THIS IS THE DECISIVE ONE: drop `recordKind` from
  // `unresolvedWcOrderRowWhere()`. Both rows below are admitted again, neither matches a known
  // family, and the guard's fail-closed branch reports `unresolved_wc_sync_row` — so this test goes
  // red at THIS reader, as it must at every other one.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shoppingSyncLogs: [
        { id: 'log-unstamped', recordKind: null },
        { id: 'log-unknown', recordKind: 'WC_SOMETHING_ELSE' },
      ],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

test('o3d-272i: a resolved park, a park on another order and an outbound row are all ignored', async () => {
  // PRECONDITION FOR THE TESTS ABOVE: the fake really evaluates the predicate. If it matched
  // everything it was handed, every assertion in this section would be about the fixture.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shoppingSyncLogs: [
        { id: 'log-synced', status: 'SYNCED' },
        { id: 'log-other-order', entityId: 'order-2' },
        { id: 'log-outbound', direction: 'TO_CONNECTOR' },
        { id: 'log-other-connector', connector: 'retired-store' },
        { id: 'log-product', entityType: 'Product' },
      ],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

// --- o3d-2y1c: a committed shipment is local evidence that fulfilment has started ----------------
//
// Before this, `tx.shipment.findMany` was read ONLY to collect ids for the accounting checks and
// nothing here blocked on a shipment. deleteSalesOrder accepts ALLOCATED as deletable, shipment
// confirmation leaves the order ALLOCATED, and `ShipmentLine.lineId` is ON DELETE RESTRICT — so the
// `salesOrderLine.deleteMany` inside the delete transaction raised a raw foreign-key violation and
// rolled the whole thing back. The operator saw a database error instead of a reason.

test('o3d-2y1c: a PICKING shipment is refused with a reason instead of hitting the FK restrict', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ shipments: [{ id: 'ship-1', status: 'PICKING' }] }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'committed_shipment')
  // Names WHAT blocks it...
  assert.match(blocker!.message, /1 picking/)
  // ...and what the operator can actually do about it. Cancellation is a real remedy here:
  // cancelSalesOrderFulfillmentState deletes PICKING/PACKED shipments with the allocation release.
  assert.match(blocker!.message, /Cancel the order instead/)
  // o3d-2k5: and the remedy that KEEPS the order — reopening reverts the shipment to a PENDING
  // draft, and PENDING is deliberately not a blocker here, so this genuinely clears it.
  assert.match(blocker!.message, /"Reopen for repack"/)
})

test('o3d-2y1c: a PACKED shipment blocks too, and several are summarised by status', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: [
        { id: 'ship-1', status: 'PACKED' },
        { id: 'ship-2', status: 'PICKING' },
        { id: 'ship-3', status: 'PICKING' },
        // A draft alongside them must not be counted — it is retired by the release, not a blocker.
        { id: 'ship-4', status: 'PENDING' },
      ],
    }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'committed_shipment')
  assert.match(blocker!.message, /1 packed, 2 picking/)
  assert.doesNotMatch(blocker!.message, /pending/)
})

test('o3d-2y1c: a PENDING draft shipment alone does NOT block — the release retires it', async () => {
  // Non-vacuity guard, and the reason the original report’s literal case can no longer be the
  // regression test: releaseOrderAllocationsInTx deletes unbacked drafts (and their ShipmentLine
  // rows cascade) before the order lines are deleted, so a PENDING-only order deletes cleanly.
  // Blocking on it would make every ordinary confirmed-allocation order permanently undeletable.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ shipments: [{ id: 'ship-1', status: 'PENDING' }, 'ship-2'] }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker, null)
})

test('o3d-2y1c: a SHIPPED shipment blocks and is NOT offered cancellation as the remedy', async () => {
  // Cancelling does not un-dispatch anything — cancelSalesOrderFulfillmentState leaves SHIPPED
  // shipments alone — so advising it here would be advice that provably cannot work.
  // Reachable on a status-deletable (ALLOCATED) order since o3d-0i5y stopped promoting an order
  // that shipped short to SHIPPED.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ shipments: [{ id: 'ship-1', status: 'SHIPPED' }] }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'committed_shipment')
  assert.match(blocker!.message, /1 shipped/)
  assert.match(blocker!.message, /refund or return/)
  assert.doesNotMatch(blocker!.message, /Cancel the order instead/)
})

test('o3d-2y1c: a committed shipment outranks WMS evidence but not a posted accounting document', async () => {
  const overWms = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: [{ id: 'ship-1', status: 'PACKED' }],
      pushLink: { state: 'SYNCED', externalOrderId: 'wms-9', externalOrderNumber: 'WN-9' },
    }),
    'order-1',
    STAMPS,
  )
  // Physical stock the warehouse holds is a more binding fact than a WMS document record.
  assert.equal(overWms?.code, 'committed_shipment')

  const underPostedInvoice = await findSalesOrderDeleteBlocker(
    makeTx({
      shipments: [{ id: 'ship-1', status: 'PACKED' }],
      order: { accountingInvoiceId: 'INV-1' },
    }),
    'order-1',
    STAMPS,
  )
  // A posted invoice needs a finance reversal first; saying "cancel the order" would leave a live
  // receivable behind, so the accounting blocker must still be the one shown.
  assert.equal(underPostedInvoice?.code, 'accounting_document_exists')
})

// ---------------------------------------------------------------------------
// o3d-anu8 — SAY WHOSE CLAIM IT IS.
//
// "is already POSTED as X" is a statement about the ledger. On an operator-settled row nobody has
// read the ledger: a human typed X in. The order must still not be deleted, but the instruction
// "reverse it in the accounting system" assumes the document exists, which is precisely what has
// not been established.
// ---------------------------------------------------------------------------

test('[o3d-anu8] an OPERATOR-ASSERTED posted document blocks, and the message does not state it as fact', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [syncLog({
        status: 'SYNCED',
        externalTransactionId: 'INV-TYPED-IN',
        settlementBasis: 'OPERATOR_ASSERTION',
      })],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /an OPERATOR\s+recorded as POSTED/)
  assert.match(blocker!.message, /assertion, not a confirmation/)
  assert.doesNotMatch(blocker!.message, /is already POSTED as/,
    'the connector-confirmed wording claims the ledger holds it, and nothing here has asked')
})

test('[o3d-anu8] a connector-confirmed posted document outranks an asserted one', async () => {
  // Both block; the question is which remedy the operator is shown. The one resting on something the
  // ledger actually said wins.
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({
      syncLogs: [
        syncLog({ id: 'asserted', status: 'SYNCED', externalTransactionId: 'INV-TYPED-IN', settlementBasis: 'OPERATOR_ASSERTION' }),
        syncLog({ id: 'real', status: 'SYNCED', externalTransactionId: 'INV-REAL', settlementBasis: null }),
      ],
    }),
    'order-1',
    STAMPS,
  )

  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker!.message, /is already POSTED as INV-REAL/)
})

test('o3d-2k5r r4: an AMBIGUOUS_CREATE park blocks the delete, and does not prescribe a cancel it cannot perform', async () => {
  // The park is the state whose whole content is "a create left and we never learned the outcome".
  // provesNoRemoteWmsCall must refuse it — the ONLY state that proves anything is a
  // recordValidationFailure-CREATED disposition — and the refusal must not tell the operator to
  // cancel the order "so the WMS order is withdrawn", because there is no id to withdraw.
  const { provesNoRemoteWmsCall } = await import('@/lib/domain/wms/order-push-sweep')
  assert.equal(
    provesNoRemoteWmsCall({ state: 'AMBIGUOUS_CREATE', dispatchedCallFloor: 1, pushedAt: null, externalOrderId: null }),
    false,
  )
  // ...and at dispatchedCallFloor 0 as well: the state alone is disqualifying, so a park written by a future
  // writer that forgot the dispatchedCallFloor floor still cannot be read as proof.
  assert.equal(
    provesNoRemoteWmsCall({ state: 'AMBIGUOUS_CREATE', dispatchedCallFloor: 0, pushedAt: null, externalOrderId: null }),
    false,
  )

  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ pushLink: { state: 'AMBIGUOUS_CREATE', externalOrderId: null, externalOrderNumber: null, dispatchedCallFloor: 1, pushedAt: null } }),
    'order-1',
    STAMPS,
  )
  assert.equal(blocker?.code, 'wms_order_push_link', 'the delete is refused')
  assert.match(blocker!.message, /no recorded outcome/i)
  assert.doesNotMatch(blocker!.message, /so the WMS order is withdrawn/)
})

// ---------------------------------------------------------------------------
// o3d-1e7sl (G1, slice 1c of o3d-f709) - THE DELETE GUARD ASKS THE LEDGER-STANDING MODULE, ONE CASE PER STANDING.
//
// The guard blocks on every row that MAY HAVE REACHED THE LEDGER (`MAY_HAVE_REACHED_LEDGER_WHERE`): anything
// except a row PROVEN never to have been sent. The rows below are one per standing, for the document query
// (rows keyed to the order) and the daily-batch query (rows keyed to the batch the order was staged into).
// Each case asserts the standing of the fixture BEFORE asserting the decision, so a fixture that drifted into
// another shape fails on the precondition rather than passing for the wrong reason.
// ---------------------------------------------------------------------------

type StandingCase = {
  name: string
  standing: LedgerStanding
  row: Partial<SyncLogRow>
  blocks: boolean
  /** What the message must say (when it blocks). */
  says?: RegExp
  /** What it must NOT say - the sentences that would claim a ledger state the standing does not prove. */
  neverSays?: RegExp
}

const NOT_A_FACT = /nothing was posted|never reached|was never sent|nothing has been debited/i
const STANDING_CASES: StandingCase[] = [
  {
    name: 'CONFIRMED_POSTED (SYNCED with the connector\'s id)', standing: 'CONFIRMED_POSTED',
    row: { status: 'SYNCED', externalTransactionId: 'INV-C' }, blocks: true, says: /is already POSTED as INV-C/, neverSays: /UNPROVEN/,
  },
  {
    name: 'ASSERTED_POSTED (SYNCED with an operator-typed id)', standing: 'ASSERTED_POSTED',
    row: { status: 'SYNCED', externalTransactionId: 'INV-T', settlementBasis: 'OPERATOR_ASSERTION' }, blocks: true,
    says: /an OPERATOR\s+recorded as POSTED \(INV-T\)/, neverSays: /is already POSTED as/,
  },
  {
    name: 'ASSERTED_NOT_POSTED (operator settled NOT_POSTED: CANCELLED, no id)', standing: 'ASSERTED_NOT_POSTED',
    row: { status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' }, blocks: true,
    says: /settled as NOT POSTED[\s\S]*assertion, not proof[\s\S]*UNPROVEN/, neverSays: NOT_A_FACT,
  },
  {
    name: 'PROVEN_NOT_POSTED (orphan sweep stamped it pre-call)', standing: 'PROVEN_NOT_POSTED',
    row: { status: 'CANCELLED', abandonedBeforeRemoteCall: true }, blocks: false,
  },
  {
    name: 'PROVEN_NOT_POSTED (verified reversal, id kept)', standing: 'PROVEN_NOT_POSTED',
    row: { status: 'CANCELLED', externalTransactionId: 'PAY-9', settlementBasis: 'VERIFIED_REVERSAL' }, blocks: false,
  },
  {
    name: 'UNKNOWN (CANCELLED by a canceller that recorded nothing)', standing: 'UNKNOWN',
    row: { status: 'CANCELLED' }, blocks: true, says: /UNPROVEN/, neverSays: NOT_A_FACT,
  },
  {
    name: 'UNKNOWN (FAILED, nothing else)', standing: 'UNKNOWN',
    row: { status: 'FAILED' }, blocks: true, says: /is FAILED[\s\S]*does not prove nothing was posted/,
  },
  {
    name: 'UNKNOWN (a basis this build does not recognise, on SYNCED)', standing: 'UNKNOWN',
    row: { status: 'SYNCED', externalTransactionId: 'INV-N', settlementBasis: 'SOMETHING_NEWER' }, blocks: true, says: /UNPROVEN/, neverSays: /is already POSTED as/,
  },
  {
    // THE PRODUCER-SIDE HOLD'S SHADOW: IMS did not send it, the operation's real owner may have. It blocks, and says it is unproven.
    name: 'SHADOW_NOT_SENT_BY_IMS (a shadow: CANCELLED + HELD_SHADOW, no id)', standing: 'SHADOW_NOT_SENT_BY_IMS',
    row: { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true }, blocks: true,
    says: /recorded as a SHADOW instead of sending[\s\S]*says nothing about whether the document exists[\s\S]*UNPROVEN/, neverSays: NOT_A_FACT,
  },
  {
    name: 'LIVE_WORK (PENDING)', standing: 'LIVE_WORK',
    row: { status: 'PENDING' }, blocks: true, says: /queued to xero/,
  },
  {
    name: 'LIVE_WORK (PROCESSING)', standing: 'LIVE_WORK',
    row: { status: 'PROCESSING' }, blocks: true, says: /IN FLIGHT/,
  },
]

test('[o3d-1e7sl G1] the document query: one case per standing, the standing asserted first', async () => {
  let blocking = 0
  let free = 0
  for (const c of STANDING_CASES) {
    const row = syncLog(c.row)
    const standing = ledgerStanding(row as never)
    console.log(`# G1 document precondition: ${c.name}: ${JSON.stringify(c.row)} => ${standing}`)
    assert.equal(standing, c.standing, `fixture is not the standing it names: ${c.name}`)
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', STAMPS)
    assert.equal(blocker !== null, c.blocks, c.name)
    if (!c.blocks) { free += 1; continue }
    blocking += 1
    assert.equal(blocker!.code, 'accounting_sync_live', c.name)
    if (c.says) assert.match(blocker!.message, c.says, c.name)
    if (c.neverSays) assert.doesNotMatch(blocker!.message, c.neverSays, c.name)
  }
  console.log(`# G1 document cases: ${STANDING_CASES.length} (${blocking} block, ${free} stay deletable)`)
  assert.ok(blocking > 0 && free > 0, 'the decision splits both ways, so the agreement is not vacuous')
  assert.deepEqual(
    [...new Set(STANDING_CASES.map((c) => c.standing))].sort(),
    ['ASSERTED_NOT_POSTED', 'ASSERTED_POSTED', 'CONFIRMED_POSTED', 'LIVE_WORK', 'PROVEN_NOT_POSTED', 'SHADOW_NOT_SENT_BY_IMS', 'UNKNOWN'],
    'every standing is exercised',
  )
})

test('[o3d-1e7sl G1] the daily-batch query: the same standings decide the same way', async () => {
  let blocking = 0
  for (const c of STANDING_CASES) {
    const row = syncLog({
      ...c.row,
      id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20',
    })
    assert.equal(ledgerStanding(row as never), c.standing, `precondition: ${c.name}`)
    const blocker = await findSalesOrderDeleteBlocker(
      makeTx({ syncLogs: [row] }),
      'order-1',
      { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT },
    )
    assert.equal(blocker !== null, c.blocks, `batch: ${c.name}`)
    if (!c.blocks) continue
    blocking += 1
    assert.equal(blocker!.code, 'daily_batch_staged', c.name)
    // A batch row that is neither confirmed nor queued is an unproven claim and must say so.
    if (c.standing === 'ASSERTED_NOT_POSTED' || c.standing === 'SHADOW_NOT_SENT_BY_IMS' || (c.standing === 'UNKNOWN' && c.row.status === 'CANCELLED')) {
      assert.match(blocker!.message, /UNPROVEN/, c.name)
    }
    assert.doesNotMatch(blocker!.message, NOT_A_FACT, c.name)
  }
  console.log(`# G1 batch cases: ${STANDING_CASES.length}, ${blocking} block`)
  assert.ok(blocking > 0)
})

test('[o3d-1e7sl G1] an order whose invoice sync an operator settled NOT_POSTED can no longer be hard-deleted (C1)', async () => {
  // The headline user-visible effect, isolated: this is the exact row the old comment called "the one place
  // in this guard where a human's word, and not evidence, is what lets a delete through".
  const row = syncLog({ status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' })
  assert.equal(ledgerStanding(row as never), 'ASSERTED_NOT_POSTED')
  const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', STAMPS)
  assert.equal(blocker?.code, 'accounting_sync_live')
  // and the remedy is one the operator can perform: cancel instead of delete.
  assert.match(blocker!.message, /cancel\s+the order instead/i)
})

test('[o3d-1e7sl G1] with several rows the confirmed document outranks an unproven retirement', async () => {
  const blocker = await findSalesOrderDeleteBlocker(
    makeTx({ syncLogs: [
      syncLog({ id: 'unproven', status: 'CANCELLED' }),
      syncLog({ id: 'asserted-not-posted', status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' }),
      syncLog({ id: 'confirmed', status: 'SYNCED', externalTransactionId: 'INV-REAL' }),
    ] }),
    'order-1',
    STAMPS,
  )
  assert.match(blocker!.message, /is already POSTED as INV-REAL/)
})

// ---------------------------------------------------------------------------
// Codex round 2 (HIGH): a reversal is advised UNCONDITIONALLY only for a CONFIRMED_POSTED batch journal.
// ---------------------------------------------------------------------------
test('[o3d-1e7sl Codex r2] the daily-batch message says "reverse ONLY if it exists" for every standing but CONFIRMED_POSTED', async () => {
  const CONDITIONAL = /Check the accounting system for that journal\. Reverse it ONLY if it exists there; otherwise there is nothing to undo\. Either way, cancel the order instead of deleting it/
  const UNCONDITIONAL = /The batch journal cannot be un-posted from here — cancel the order and have finance reverse the batch entry\./
  const cases: Array<{ name: string; standing: LedgerStanding; row: Partial<SyncLogRow>; unconditional: boolean }> = [
    { name: 'CONFIRMED_POSTED', standing: 'CONFIRMED_POSTED', row: { status: 'SYNCED', externalTransactionId: 'J-1' }, unconditional: true },
    { name: 'ASSERTED_POSTED', standing: 'ASSERTED_POSTED', row: { status: 'SYNCED', externalTransactionId: 'J-T', settlementBasis: 'OPERATOR_ASSERTION' }, unconditional: false },
    { name: 'ASSERTED_NOT_POSTED', standing: 'ASSERTED_NOT_POSTED', row: { status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' }, unconditional: false },
    // the reachable one: a CLAIMED batch row (revision > 0, PENDING after a failed attempt) retired by the orphan sweep after
    // a connector switch is CANCELLED with no id; the sweep's pre-call stamp is only true of a row nobody claimed.
    { name: 'UNKNOWN: a previously CLAIMED PENDING batch row retired after a connector switch', standing: 'UNKNOWN', row: { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: null }, unconditional: false },
    { name: 'UNKNOWN: FAILED batch row', standing: 'UNKNOWN', row: { status: 'FAILED' }, unconditional: false },
    { name: 'LIVE_WORK: queued', standing: 'LIVE_WORK', row: { status: 'PENDING' }, unconditional: false },
    { name: 'LIVE_WORK: in flight', standing: 'LIVE_WORK', row: { status: 'PROCESSING' }, unconditional: false },
  ]
  let unconditionalCount = 0
  for (const c of cases) {
    const row = syncLog({ ...c.row, id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20' })
    assert.equal(ledgerStanding(row as never), c.standing, `fixture is not the standing it names: ${c.name}`)
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT })
    assert.equal(blocker?.code, 'daily_batch_staged', c.name)
    const m = blocker!.message
    console.log(`# r2 batch precondition: ${c.name} => ${c.unconditional ? 'unconditional' : 'conditional'}`)
    // each standing states its own account before the instruction: whose word, or that it is unproven, or that it is queued.
    const lead = c.standing === 'ASSERTED_POSTED' ? /typing its id in; IMS did not verify it against the ledger/
      : c.standing === 'LIVE_WORK' ? /queued or in flight and has not been confirmed as posted/
      : c.standing === 'CONFIRMED_POSTED' ? null : /UNPROVEN/
    if (lead) assert.match(m, lead, `${c.name}: its own account precedes the instruction`)
    if (c.unconditional) { unconditionalCount += 1; assert.match(m, UNCONDITIONAL, c.name); assert.doesNotMatch(m, /ONLY if it exists/, c.name) }
    else {
      assert.match(m, CONDITIONAL, c.name)
      assert.doesNotMatch(m, UNCONDITIONAL, `${c.name}: no unconditional reversal advice`)
      // and the ONLY mention of finance reversing is after the existence condition.
      assert.doesNotMatch(m, /have finance reverse/, `${c.name}: the trailing unconditional clause is gone`)
    }
  }
  assert.equal(unconditionalCount, 1)
})

test('[o3d-1e7sl Codex r2] the document-level messages give reversal/credit advice only on a CONFIRMED standing or conditional on existence', async () => {
  for (const c of STANDING_CASES) {
    if (!c.blocks) continue
    const row = syncLog(c.row)
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row] }), 'order-1', STAMPS)
    const m = blocker!.message
    if (/reversal|credit note|reverse/i.test(m) && c.standing !== 'CONFIRMED_POSTED') {
      assert.match(m, /If it is there|if the document is there|Check the (accounting system|connector)|Open it in the accounting system first|depending on the outcome|check the ledger for the document/i, `${c.name}: reversal advice must be conditional on the document existing`)
    }
    if (c.standing === 'CONFIRMED_POSTED') assert.match(m, /needs an explicit reversal or credit note/)
  }
})

// ---------------------------------------------------------------------------
// Codex round 3 (HIGH): the check is UNIVERSAL over the COMPLETE rendered message, not a regex a conditional clause can satisfy.
// ---------------------------------------------------------------------------
test('[o3d-1e7sl Codex r3] the checker can fail: the round-2 shape (conditional clause then an unconditional one) is flagged', () => {
  assert.equal(unconditionalMoneySentences(ROUND_2_SHAPE).length, 1)
  assert.equal(unconditionalMoneySentences('Reverse it ONLY if it exists there. Cancel the order instead.').length, 0)
  assert.equal(unconditionalMoneySentences('The batch journal cannot be un-posted from here — cancel the order and have finance reverse the batch entry.').length, 1)
})

test('[o3d-1e7sl Codex r3] no rendering for a non-CONFIRMED standing has an unconditional reverse / credit / void / re-post sentence - document AND batch queries, every standing', async () => {
  let rendered = 0
  let confirmed = 0
  for (const query of ['document', 'batch'] as const) {
    for (const c of STANDING_CASES) {
      if (!c.blocks) continue
      const base = query === 'batch'
        ? { ...c.row, id: 'a2', type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20' }
        : c.row
      const row = syncLog(base)
      assert.equal(ledgerStanding(row as never), c.standing, `precondition (${query}): ${c.name}`)
      const blocker = await findSalesOrderDeleteBlocker(
        makeTx({ syncLogs: [row] }), 'order-1',
        query === 'batch' ? { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT } : STAMPS,
      )
      assert.ok(blocker, `${query}: ${c.name} blocks`)
      const offending = unconditionalMoneySentences(blocker!.message)
      rendered += 1
      console.log(`# r3 universal (${query}) ${c.name}: ${offending.length} unconditional sentence(s)`)
      if (c.standing === 'CONFIRMED_POSTED') {
        confirmed += 1
        assert.ok(offending.length >= 1, `${query}: the CONFIRMED_POSTED rendering keeps its unconditional reversal instruction`)
      } else {
        assert.deepEqual(offending, [], `${query}: ${c.name}: unconditional money instruction(s) on a non-confirmed standing`)
        assert.deepEqual(unlicensedHistoryClaims(blocker!.message, null), [], `${query}: ${c.name}: a history claim (IMS "did not verify that settlement against the ledger" / "never asked" ...) its standing does not license (Codex r5)`)
      }
    }
  }
  console.log(`# r3 universal: ${rendered} renderings, ${confirmed} confirmed`)
  assert.equal(confirmed, 2)
  assert.ok(rendered >= 16)
})

// ---------------------------------------------------------------------------
// THE DURABLE SHADOW RECORD AT THE DELETE GUARD. Retention deletes the CANCELLED / HELD_SHADOW sync row (a shadow holds no ledger
// claim) but outbound_shadow_writes persists, and a shadow is not proof the document is absent: the writer that owns the operation
// in this phase may have posted it. With the sync row gone the record is the only evidence left. Named mutation
// `ignore-durable-shadow`: the guard stops asking the shadow store; the "sync row gone, shadow remains" arms go red.
// ---------------------------------------------------------------------------
test('[durable shadow] the sync row is GONE but the shadow record remains => the order delete is BLOCKED, with an UNPROVEN, conditional sentence', async () => {
  const shadow = { destination: 'xero', operation: 'sales.invoice', subject_type: 'SalesOrder', subject_id: 'order-1' }
  const tx = makeTx({ syncLogs: [], shadows: [shadow] })
  console.log('# precondition: sync rows = 0, shadow records = 1')
  const blocker = await findSalesOrderDeleteBlocker(tx, 'order-1', STAMPS)
  assert.equal(blocker?.code, 'accounting_shadow_recorded')
  assert.match(blocker!.message, /UNPROVEN/)
  assert.match(blocker!.message, /If it exists there/)
  assert.deepEqual(unconditionalMoneySentences(blocker!.message), [], 'no unconditional reverse/credit instruction on an unproven standing')
  // ISOLATING: the same order, no shadow record, no sync row: deletable.
  assert.equal(await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [], shadows: [] }), 'order-1', STAMPS), null)
  // Scoping: another order's shadow, another destination's shadow do not block.
  assert.equal(await findSalesOrderDeleteBlocker(makeTx({ shadows: [{ ...shadow, subject_id: 'order-2' }] }), 'order-1', STAMPS), null)
  assert.equal(await findSalesOrderDeleteBlocker(makeTx({ shadows: [{ ...shadow, destination: 'woocommerce' }] }), 'order-1', STAMPS), null)
})

test('[durable shadow] a retained shadow sync row and its record are ONE blocker (no second, redundant sentence)', async () => {
  const shadow = { destination: 'xero', operation: 'sales.invoice', subject_type: 'SalesOrder', subject_id: 'order-1' }
  const row = syncLog({ status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true })
  assert.equal(ledgerStanding({ ...row, externalTransactionId: row.externalTransactionId ?? null, settlementBasis: row.settlementBasis ?? null, abandonedBeforeRemoteCall: row.abandonedBeforeRemoteCall ?? null }), 'SHADOW_NOT_SENT_BY_IMS', 'PRECONDITION: the retained row reads as a shadow')
  const blocker = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [row], shadows: [shadow] }), 'order-1', STAMPS)
  assert.equal(blocker?.code, 'accounting_sync_live')
})

test('[durable shadow] a shipment-keyed and a batch-keyed shadow record also block, the batch one by its staged reference', async () => {
  const shipmentShadow = { destination: 'xero', operation: 'inventory.journals', subject_type: 'Shipment', subject_id: 'ship-9' }
  const blockerShip = await findSalesOrderDeleteBlocker(makeTx({ shipments: ['ship-9'], shadows: [shipmentShadow] }), 'order-1', STAMPS)
  assert.equal(blockerShip?.code, 'accounting_shadow_recorded')
  const batchShadow = { destination: 'xero', operation: 'inventory.journals', subject_type: 'DailyBatch', subject_id: 'A2-2026-07-20-1a2b3c4d' }
  const stamps = { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT, inventoryAllocatedBatchRef: 'A2-2026-07-20-1a2b3c4d' }
  const blockerBatch = await findSalesOrderDeleteBlocker(makeTx({ shadows: [batchShadow] }), 'order-1', stamps)
  assert.equal(blockerBatch?.code, 'accounting_shadow_recorded')
  assert.match(blockerBatch!.message, /A2 inventory allocation/)
  assert.equal(await findSalesOrderDeleteBlocker(makeTx({ shadows: [{ ...batchShadow, subject_id: 'A2-2026-07-19-ffff0000' }] }), 'order-1', stamps), null, 'ISOLATING: another day\'s batch shadow does not block')
})

// ---------------------------------------------------------------------------
// THE WAREHOUSE SHADOW AT THE DELETE GUARD. While the producer-side hold stands for the warehouse the push sweep records a shadow of the
// order create instead of making a link, so "no push link" no longer proves nothing was called: the writer that owns creation in this phase
// may have made the warehouse order. Named mutation `ignore-warehouse-shadow`: the guard stops asking for mintsoft shadows; the arms go red.
// ---------------------------------------------------------------------------
async function withMintsoftEnforcement<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  if (value === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = value
  try { return await fn() } finally {
    if (saved === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = saved
  }
}

test('[warehouse shadow] no push link but a durable mintsoft shadow of the create => BLOCKED whatever the enforcement switch says; no record, another order and another destination are the controls', async () => {
  const shadow = { destination: 'mintsoft', operation: 'order.create', subject_type: 'SalesOrder', subject_id: 'order-1' }
  console.log('# precondition: no push link, one mintsoft shadow record')
  await withMintsoftEnforcement('mintsoft', async () => {
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [shadow] }), 'order-1', STAMPS)
    assert.equal(blocker?.code, 'wms_shadow_recorded')
    assert.match(blocker!.message, /SHADOW/)
    assert.match(blocker!.message, /order\.create/)
    assert.match(blocker!.message, /does not say the warehouse has no order/)
    assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [] }), 'order-1', STAMPS), null, 'CONTROL: no record, deletable')
    assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [{ ...shadow, subject_id: 'order-2' }] }), 'order-1', STAMPS), null, 'CONTROL: another order')
    assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [{ ...shadow, destination: 'woocommerce' }] }), 'order-1', STAMPS), null, 'CONTROL: another destination')
  })
  // The record OUTLIVES the switch: the bridge's warehouse order does not go away because enforcement was turned off.
  for (const value of [undefined, 'xero']) {
    await withMintsoftEnforcement(value, async () => {
      const blocker = await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [shadow] }), 'order-1', STAMPS)
      assert.equal(blocker?.code, 'wms_shadow_recorded', `switch ${String(value)}: a recorded shadow still refuses the delete`)
      assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [] }), 'order-1', STAMPS), null, `switch ${String(value)}: an order with NO record deletes as before`)
    })
  }
})

test('[batch sentence] a SHADOW batch journal is not described as an operator settlement or a retirement; the other unproven standings keep that sentence', async () => {
  const stamps = { ...STAMPS, inventoryAllocatedDate: A2_STAGED_AT, inventoryAllocatedBatchRef: 'A2-2026-07-20-1a2b3c4d' }
  const batchRow = (overrides: Partial<SyncLogRow>) => syncLog({ type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', referenceId: 'A2-2026-07-20-1a2b3c4d', status: 'CANCELLED', abandonedBeforeRemoteCall: true, ...overrides })
  const shadow = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [batchRow({ settlementBasis: 'HELD_SHADOW' })] }), 'order-1', stamps)
  const unknown = await findSalesOrderDeleteBlocker(makeTx({ syncLogs: [batchRow({ status: 'FAILED', abandonedBeforeRemoteCall: null })] }), 'order-1', stamps)
  assert.equal(shadow?.code, 'daily_batch_staged')
  assert.match(shadow!.message, /recorded this batch journal as a SHADOW/)
  assert.doesNotMatch(shadow!.message, /operator settled it as not posted|retired with no recorded pre-call proof/)
  assert.equal(unknown?.code, 'daily_batch_staged')
  assert.match(unknown!.message, /operator settled it as not posted/, 'CONTROL: a FAILED row keeps the old sentence')
})

// ---------------------------------------------------------------------------
// THE HELD CREATE WHOSE SHADOW COULD NOT BE RECORDED. The record is best-effort (a failed write is logged, never aborts the business transaction),
// and a held create writes no link, so a transient failure leaves a paid order with NO link and NO record. The delete guard must not read that
// as "nothing was called". Named mutation `unrecorded-reads-as-clean`: the obligation check is removed; the arms go red.
// ---------------------------------------------------------------------------
test('[unrecorded held create] a paid order with no link and no shadow record is NOT deletable while the warehouse is held; unpaid, switch OFF, live and a real link are the controls', async () => {
  const paid = { paidAt: new Date('2026-07-01T00:00:00Z') }
  await withMintsoftEnforcement('mintsoft', async () => {
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [], order: paid }), 'order-1', STAMPS)
    assert.equal(blocker?.code, 'wms_create_unrecorded')
    assert.match(blocker!.message, /cannot tell whether/)
    assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [], order: { paidAt: null } }), 'order-1', STAMPS), null, 'CONTROL: an unpaid order was never owed a create')
    const recorded = await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [{ destination: 'mintsoft', operation: 'order.create', subject_type: 'SalesOrder', subject_id: 'order-1' }], order: paid }), 'order-1', STAMPS)
    assert.equal(recorded?.code, 'wms_shadow_recorded', 'a record, when there is one, is the more specific blocker')
  })
  await withMintsoftEnforcement(undefined, async () => {
    assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [], order: paid }), 'order-1', STAMPS), null, 'CONTROL: switch off is the legacy guard')
  })
  const saved = { grant: process.env.MINTSOFT_WRITE_ALLOWED, from: process.env.MINTSOFT_WRITES_LIVE_FROM }
  process.env.MINTSOFT_WRITE_ALLOWED = 'https://wms.example.test|89'
  process.env.MINTSOFT_WRITES_LIVE_FROM = '2026-06-01T00:00:00Z'
  try {
    await withMintsoftEnforcement('mintsoft', async () => {
      assert.equal(await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [], order: paid }), 'order-1', STAMPS), null, 'CONTROL: live, the sweep writes links, so no link is the legacy answer')
    })
  } finally {
    if (saved.grant === undefined) delete process.env.MINTSOFT_WRITE_ALLOWED; else process.env.MINTSOFT_WRITE_ALLOWED = saved.grant
    if (saved.from === undefined) delete process.env.MINTSOFT_WRITES_LIVE_FROM; else process.env.MINTSOFT_WRITES_LIVE_FROM = saved.from
  }
})

test('[unrecorded held create] END TO END: the real seam with a shadow write that fails answers shadowed/unrecorded, and the guard then refuses the delete', async () => {
  const { mintsoftProducerSeam } = await import('@/lib/connectors/mintsoft/producer-seam')
  const failing = { $queryRaw: async () => { throw new Error('connection reset') }, $executeRaw: async () => { throw new Error('connection reset') }, $transaction: async () => { throw new Error('connection reset') } }
  await withMintsoftEnforcement('mintsoft', async () => {
    const answer = await mintsoftProducerSeam({ operation: 'order.create', subjectType: 'SalesOrder', subjectId: 'order-1', payload: { orderNumber: 'SO-1' }, obligationAt: new Date('2026-07-01T00:00:00Z'), client: failing })
    assert.equal(answer.proceed, false)
    assert.equal('recorded' in answer && answer.recorded, false, 'PRECONDITION: the shadow could not be written')
    const blocker = await findSalesOrderDeleteBlocker(makeTx({ pushLink: null, shadows: [], order: { paidAt: new Date('2026-07-01T00:00:00Z') } }), 'order-1', STAMPS)
    assert.equal(blocker?.code, 'wms_create_unrecorded')
  })
})

// An outstanding SALES_INVOICE posting refusal (no stored FX rate, an unmapped tax code) blocks the hard delete for good, and a CANCELLED order is no exception:
// the refusal has no resolution that clears it, so the order has no sync row and would otherwise be deletable. Cancel is the remedy and the message says so.
test('a cancelled order whose sales-invoice posting refusal is still outstanding cannot be hard-deleted, and the message says to cancel', async () => {
  const refusals: Array<Record<string, unknown>> = [
    { id: 'ref-1', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'order-1', resolution: null, resolvedAt: null, suppressedAt: null, handPostClaimedAt: null },
  ]
  const withRefusals = (rows: Array<Record<string, unknown>>) => ({
    ...makeTx({ order: {} }),
    accountingPostingRefusal: {
      findFirst: async (args: { where: WhereNode }) => rows.find((row) => matches(row, args.where)) ?? null,
    },
  }) as never
  const blocker = await findSalesOrderDeleteBlocker(withRefusals(refusals), 'order-1', STAMPS)
  assert.equal(blocker?.code, 'accounting_sync_live')
  assert.match(blocker?.message ?? '', /still outstanding/)
  assert.match(blocker?.message ?? '', /cancel the order instead/)
  assert.equal(await findSalesOrderDeleteBlocker(withRefusals([{ ...refusals[0], referenceId: 'order-2' }]), 'order-1', STAMPS), null, 'CONTROL: another order\'s refusal does not block')
  assert.equal(await findSalesOrderDeleteBlocker(withRefusals([{ ...refusals[0], resolution: 'queued', resolvedAt: new Date() }]), 'order-1', STAMPS), null, 'CONTROL: a refusal resolved by a successful enqueue does not block')
})
