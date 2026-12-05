import {
  buildOutboxIdempotencyKey,
  enqueueIntegrationOutbox,
  INTEGRATION_OUTBOX_STATUS,
  type IntegrationOutboxClient,
  type IntegrationOutboxRow,
} from '@/lib/domain/integrations/outbox'
import {
  INTEGRATION_OUTBOX_OPERATIONS,
  parseIntegrationOutboxPayload,
  type XeroAccountingOutboxPayload,
} from '@/lib/domain/integrations/outbox-registry'
import { accountingCutoffInForce, xeroBeforeCutoffRefusal } from '@/lib/domain/accounting/xero-producer-seam'

export const XERO_OUTBOX_CONNECTOR = 'xero'
export const XERO_ACCOUNTING_POST_OPERATION = INTEGRATION_OUTBOX_OPERATIONS.xero.postAccountingEvent

export function buildXeroAccountingOutboxIdempotencyKey(accountingSyncLogId: string): string {
  return buildOutboxIdempotencyKey(
    XERO_OUTBOX_CONNECTOR,
    XERO_ACCOUNTING_POST_OPERATION,
    accountingSyncLogId,
  )
}

export function buildXeroAccountingOutboxPayload(accountingSyncLogId: string): XeroAccountingOutboxPayload {
  return { accountingSyncLogId }
}

export function parseXeroAccountingOutboxPayload(row: { id: string; payloadJson: unknown }): XeroAccountingOutboxPayload {
  return parseIntegrationOutboxPayload<XeroAccountingOutboxPayload>({
    connector: XERO_OUTBOX_CONNECTOR,
    operation: XERO_ACCOUNTING_POST_OPERATION,
    payloadJson: row.payloadJson,
    rowId: row.id,
  })
}

/** The client the scheduler needs: the outbox, and the sync log so the writer-side cut-off can be asked about the row itself. */
export type XeroOutboxScheduleClient = IntegrationOutboxClient & {
  accountingSyncLog: { findUnique(args: { where: { id: string }; select: { createdAt: true; type: true } }): Promise<{ createdAt: Date; type: string } | null> }
}

/** Whether the sync row predates the cut-off (retired writers exempt). A row that cannot be read is not judged here: nothing is created for a row that does not exist either way, and the claim path refuses it. */
async function refusedByWriterSideCutoff(
  client: XeroOutboxScheduleClient,
  syncLogId: string,
  context?: { env?: Record<string, string | undefined>; now?: Date },
): Promise<boolean> {
  if (!accountingCutoffInForce(context)) return false
  const born = await client.accountingSyncLog.findUnique({ where: { id: syncLogId }, select: { createdAt: true, type: true } })
  return born !== null && xeroBeforeCutoffRefusal({ createdAt: born.createdAt, type: born.type }, context) !== null
}

/**
 * Queues (or re-arms) the delivery job of one Xero sync row. THE WRITER-SIDE CUT-OFF applies here exactly as it does at the claim: a row queued
 * before the live-from instant (a retired writer's row excepted, see xeroBeforeCutoffRefusal) is never given a job and a settled job of it is never
 * re-armed. Nothing is written then and the existing job, if any, is returned as it is; null when there is none. The row's age is read here, in the
 * caller's own transaction, so the answer cannot be older than the write it guards.
 */
export async function scheduleXeroAccountingOutbox(
  client: XeroOutboxScheduleClient,
  options: {
    accountingSyncLogId: string
    nextAttemptAt?: Date | null
    attempts?: number
    resetAttempts?: boolean
    /** Test seam: the environment and clock the cut-off floor is read from. */
    cutoffContext?: { env?: Record<string, string | undefined>; now?: Date }
  },
): Promise<IntegrationOutboxRow | null> {
  if (await refusedByWriterSideCutoff(client, options.accountingSyncLogId, options.cutoffContext)) {
    return await client.integrationOutbox.findUnique({ where: { idempotencyKey: buildXeroAccountingOutboxIdempotencyKey(options.accountingSyncLogId) } })
  }
  const payload = parseXeroAccountingOutboxPayload({
    id: buildXeroAccountingOutboxIdempotencyKey(options.accountingSyncLogId),
    payloadJson: buildXeroAccountingOutboxPayload(options.accountingSyncLogId),
  })
  const row = await enqueueIntegrationOutbox({
    connector: XERO_OUTBOX_CONNECTOR,
    operation: XERO_ACCOUNTING_POST_OPERATION,
    idempotencyKey: buildXeroAccountingOutboxIdempotencyKey(options.accountingSyncLogId),
    payloadJson: payload,
    nextAttemptAt: options.nextAttemptAt ?? null,
  }, { client })

  const resetAttempts = options.resetAttempts
    || row.status === INTEGRATION_OUTBOX_STATUS.SUCCEEDED
    || row.status === INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED

  if (row.status === INTEGRATION_OUTBOX_STATUS.PROCESSING) {
    await client.integrationOutbox.updateMany({
      where: { id: row.id, status: INTEGRATION_OUTBOX_STATUS.PROCESSING, lockedAt: row.lockedAt },
      data: {
        payloadJson: payload,
        lastError: null,
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
      },
    })
    return await client.integrationOutbox.findUnique({ where: { id: row.id } }) ?? row
  }

  await client.integrationOutbox.updateMany({
    // A job the held-backlog retirement SHADOWED is a record, not work: re-arming it would erase that record and make a retired job claimable again.
    where: { id: row.id, status: { notIn: [INTEGRATION_OUTBOX_STATUS.PROCESSING, INTEGRATION_OUTBOX_STATUS.SHADOWED] } },
    data: {
      connector: XERO_OUTBOX_CONNECTOR,
      operation: XERO_ACCOUNTING_POST_OPERATION,
      idempotencyKey: buildXeroAccountingOutboxIdempotencyKey(options.accountingSyncLogId),
      payloadJson: payload,
      status: INTEGRATION_OUTBOX_STATUS.PENDING,
      nextAttemptAt: options.nextAttemptAt ?? null,
      lastError: null,
      lockedAt: null,
      lockedBy: null,
      ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
      ...(options.attempts === undefined && resetAttempts ? { attempts: 0 } : {}),
    },
  })

  return await client.integrationOutbox.findUnique({ where: { id: row.id } }) ?? row
}
