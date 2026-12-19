import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { parseAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { ACCOUNTING_WRITE_LOCK_KEY } from '@/lib/db/advisory-locks'
import { xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import {
  buildAllocatedOpeningJournal,
  buildAllocatedOpeningReferenceId,
  classifyOpeningJournal,
  computeAllocatedOpening,
  openingApplyRefusal,
  type AllocatedOpeningPlan,
  type OpeningJournalClass,
  type OpeningOrderInput,
} from '@/lib/domain/accounting/allocated-opening-journal'
import { isOnOrBeforeLock } from '@/lib/domain/accounting/daily-batch-event-date'

/**
 * The database side of the Allocated Inventory opening journal (see allocated-opening-journal.ts for the why and the rule).
 *
 *   planAllocatedOpening   READ ONLY. Every order with an A2 stamp that no opening journal covers yet, with the journal rows it names classified.
 *   applyAllocatedOpening  WRITES. Refuses unless the Xero switch is on for the journal date, once only, in ONE transaction: the opening record and
 *                          its per-order coverage first (a unique index makes a concurrent or repeated apply fail and roll the whole thing back),
 *                          then the journal through the same daily-batch journal path Group A2 uses.
 */

export const OPENING_CONNECTOR = 'xero'
const ORDER_PAGE = 500
const LOG_CHUNK = 500

type PlanClient = Pick<typeof db, 'salesOrder' | 'accountingSyncLog' | 'allocatedOpeningCoverage'>

/** The ledger and Allocated Inventory account the A2 passes must name. */
export type OpeningExpected = { connector: string; accountCode: string | null }

/** Is the Xero producer hold lifted for the allocation journal on `date`? (The hold shadows it; live and not-enforced both post.) */
export function allocationJournalSwitchOn(date: string, env?: Record<string, string | undefined>, now?: Date): boolean {
  return xeroProducerSeamVerdict({ connector: OPENING_CONNECTOR, type: 'DAILY_BATCH_INVENTORY_ALLOC', payload: { date }, ...(env ? { env } : {}), ...(now ? { now } : {}) }).kind !== 'shadow'
}

/** The mapped Allocated Inventory account, or null when it cannot be read (the connector is then still checked, the account is not). */
async function mappedAllocatedAccountOrNull(): Promise<string | null> {
  try { return (await (await import('@/lib/connectors/xero/settings')).getXeroSettings()).xero_allocated_inventory_account.trim() || null } catch { return null }
}

export async function planAllocatedOpening(client: PlanClient = db, expectedInput?: OpeningExpected): Promise<AllocatedOpeningPlan> {
  const expected = expectedInput ?? { connector: OPENING_CONNECTOR, accountCode: await mappedAllocatedAccountOrNull() }
  const covered = new Set((await client.allocatedOpeningCoverage.findMany({ select: { orderId: true } })).map((row) => row.orderId))
  const inputs: OpeningOrderInput[] = []
  const logIds = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const rows = await client.salesOrder.findMany({
      where: { allocationBatchAmount: { gt: 0 } },
      select: {
        id: true, orderNumber: true, externalOrderNumber: true, status: true,
        allocationBatchAmount: true, allocationBatchPasses: true, allocationBatchSyncLogId: true, allocationReversalAmount: true,
        shipments: { where: { allocatedReliefAmount: { not: null } }, select: { allocatedReliefAmount: true, allocatedReliefSyncLogId: true } },
        refunds: { where: { deletedAt: null, allocatedReliefAmount: { not: null } }, select: { allocatedReliefAmount: true } },
      },
      orderBy: { id: 'asc' },
      take: ORDER_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (rows.length === 0) break
    cursor = rows[rows.length - 1]!.id
    for (const row of rows) {
      if (covered.has(row.id)) continue
      for (const pass of parseAllocationDebitPasses(row.allocationBatchPasses) ?? []) if (pass.syncLogId) logIds.add(pass.syncLogId)
      if (row.allocationBatchSyncLogId) logIds.add(row.allocationBatchSyncLogId)
      for (const shipment of row.shipments) if (shipment.allocatedReliefSyncLogId) logIds.add(shipment.allocatedReliefSyncLogId)
      inputs.push({
        id: row.id,
        orderRef: row.orderNumber ?? row.externalOrderNumber ?? row.id.slice(0, 8),
        status: String(row.status),
        allocationBatchAmount: row.allocationBatchAmount,
        allocationBatchPasses: row.allocationBatchPasses,
        allocationBatchSyncLogId: row.allocationBatchSyncLogId,
        allocationReversalAmount: row.allocationReversalAmount,
        shipments: row.shipments,
        refunds: row.refunds,
      })
    }
    if (rows.length < ORDER_PAGE) break
  }
  const classes = new Map<string, OpeningJournalClass>()
  const ids = [...logIds]
  for (let i = 0; i < ids.length; i += LOG_CHUNK) {
    const chunk = ids.slice(i, i + LOG_CHUNK)
    const logs = await client.accountingSyncLog.findMany({ where: { id: { in: chunk } }, select: { ...LEDGER_STANDING_SELECT, id: true } })
    const found = new Map(logs.map((log) => [log.id, log]))
    for (const id of chunk) classes.set(id, classifyOpeningJournal(found.get(id) as never))
  }
  return computeAllocatedOpening({ orders: inputs, classOf: (id) => classes.get(id) ?? 'missing', expected })
}

export type ApplyOpeningInput = {
  /** The journal's date, YYYY-MM-DD (the day IMS takes over Xero posting). */
  date: string
  by: string
  note: string | null
  /** The digest of the plan the operator reviewed (printed by the dry run). The plan recomputed under lock must match it, or nothing is written. */
  planDigest: string
  /** Test seams. */
  lockDate?: () => Promise<string | null>
  /** Test seam: the client and plan reader (default: the real db and planAllocatedOpening). */
  client?: Pick<typeof db, '$transaction'>
  planFn?: (client: PlanClient, expected: OpeningExpected) => Promise<AllocatedOpeningPlan>
  env?: Record<string, string | undefined>
}

export type ApplyOpeningOutcome =
  | { ok: true; journalId: string; syncLogId: string; referenceId: string; amount: number; orderCount: number }
  | { ok: false; refused: string }

export async function applyAllocatedOpening(input: ApplyOpeningInput): Promise<ApplyOpeningOutcome> {
  const { getXeroSettings } = await import('@/lib/connectors/xero/settings')
  const settings = await getXeroSettings()
  const allocatedAccount = settings.xero_allocated_inventory_account.trim()
  const inventoryAccount = settings.xero_inventory_account.trim()
  if (!allocatedAccount || !inventoryAccount) return { ok: false, refused: 'The Allocated Inventory and Inventory accounts are not both mapped (Sync > Xero > Account Mapping).' }
  if (allocatedAccount === inventoryAccount) return { ok: false, refused: 'The Allocated Inventory and Inventory accounts are the same account; the journal would move nothing.' }
  const lockDate = input.lockDate ? await input.lockDate() : (await (await import('@/lib/connectors/xero/books-lock-date')).refreshXeroBooksLockDate(settings.xero_books_lock_date)).lockDate

  const { createPendingSyncLog } = await import('@/lib/connectors/xero/daily-sync')
  const { getBaseCurrencyCode } = await import('@/lib/base-currency')
  const currency = await getBaseCurrencyCode()
  const client = input.client ?? db
  const readPlan = input.planFn ?? planAllocatedOpening
  const expected: OpeningExpected = { connector: OPENING_CONNECTOR, accountCode: allocatedAccount }

  try {
    return await client.$transaction(async (tx) => {
      // SERIALISE AGAINST THE A2 WRITERS. The daily batch (which stamps A2 passes on orders) holds this same accounting-write lock for the whole run, and
      // refund creation takes it to commit, so once we hold it no A2 stamp, refund or relief can land until we commit. Then the plan is recomputed HERE, in
      // this transaction, and must equal the plan the operator reviewed: an order stamped between the dry run and now changes the digest and nothing is written.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCOUNTING_WRITE_LOCK_KEY})`
      const existing = await tx.allocatedOpeningJournal.findUnique({ where: { connector_accountCode: { connector: OPENING_CONNECTOR, accountCode: allocatedAccount } }, select: { id: true } })
      const plan = await readPlan(tx as never, expected)
      const refusal = openingApplyRefusal({
        switchOn: allocationJournalSwitchOn(input.date, input.env),
        alreadyRecorded: existing !== null,
        plan,
        lockedDay: isOnOrBeforeLock(input.date, lockDate),
        expectedDigest: input.planDigest,
      })
      if (refusal) return { ok: false as const, refused: refusal }
      const referenceId = buildAllocatedOpeningReferenceId(input.date, plan.orders.map((order) => order.orderId))
      const payload = buildAllocatedOpeningJournal({ date: input.date, referenceId, orderCount: plan.orders.length, amount: plan.journalAmount, allocatedAccount, inventoryAccount })
      // The record and its coverage FIRST: the unique index on (connector, account) makes a second apply fail here, before any journal is queued, and the
      // whole transaction (journal included) rolls back.
      const journal = await tx.allocatedOpeningJournal.create({
        data: {
          connector: OPENING_CONNECTOR, accountCode: allocatedAccount, inventoryAccountCode: inventoryAccount,
          journalDate: new Date(`${input.date}T00:00:00.000Z`), amountBase: plan.journalAmount, orderCount: plan.orders.length,
          referenceId, recordedBy: input.by, note: input.note,
          orders: { create: plan.orders.map((order) => ({ orderId: order.orderId, orderRef: order.orderRef, amountBase: order.amount, shadowDebit: order.shadowDebit, shadowRelief: order.shadowRelief })) },
        },
        select: { id: true },
      })
      const outcome = { queued: false }
      const syncLogId = await createPendingSyncLog(tx as never, { type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceId, currency, payload }, outcome)
      if (!outcome.queued) throw new OpeningNotQueuedError(syncLogId)
      await tx.allocatedOpeningJournal.update({ where: { id: journal.id }, data: { syncLogId } })
      await tx.activityLog.create({
        data: {
          entityType: 'SYSTEM', action: 'allocated_opening_journal_queued', tag: 'sync', level: 'WARNING',
          description: `Allocated Inventory opening journal ${referenceId} queued by ${input.by}: DR ${allocatedAccount} / CR ${inventoryAccount} £${plan.journalAmount.toFixed(2)} for ${plan.orders.length} open order(s) whose Group A2 debit was held as a shadow, dated ${input.date}.`,
          metadata: { referenceId, syncLogId, amount: plan.journalAmount, orderCount: plan.orders.length, skipped: plan.skipped.length },
        },
      })
      return { ok: true as const, journalId: journal.id, syncLogId, referenceId, amount: plan.journalAmount, orderCount: plan.orders.length }
    }, { timeout: 120_000, maxWait: 30_000 })
  } catch (error) {
    if (error instanceof OpeningNotQueuedError) return { ok: false, refused: `The producer hold recorded the opening journal as a shadow instead of queuing it (sync row ${error.shadowId}); nothing was changed. The switch is not fully on for ${input.date}.` }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return { ok: false, refused: 'An opening journal was recorded for this connector and account (or one of these orders) by another run; it is never posted twice and nothing was changed.' }
    throw error
  }
}

class OpeningNotQueuedError extends Error {
  constructor(readonly shadowId: string) {
    super(`the opening journal was recorded as a shadow (${shadowId})`)
    this.name = 'OpeningNotQueuedError'
  }
}

/** The recorded opening journals of one connector and account, with their coverage counts (read only; for the level reconciliation and the operator). */
export async function loadAllocatedOpeningRecords(input: { connector: string; accountCode: string; client?: Pick<typeof db, 'allocatedOpeningJournal'> }): Promise<Array<{ id: string; referenceId: string; syncLogId: string | null; amountBase: number; orderCount: number; journalDate: string }>> {
  const rows = await (input.client ?? db).allocatedOpeningJournal.findMany({
    where: { connector: input.connector, accountCode: input.accountCode },
    select: { id: true, referenceId: true, syncLogId: true, amountBase: true, orderCount: true, journalDate: true },
  })
  return rows.map((row) => ({ id: row.id, referenceId: row.referenceId, syncLogId: row.syncLogId, amountBase: Number(row.amountBase), orderCount: row.orderCount, journalDate: row.journalDate.toISOString().slice(0, 10) }))
}
