/**
 * "THE REST FOLLOWS": the shop paid less than a case asked, and a second request is made for the difference, waiting for its own payment.
 *
 * The intention is written on the case in the same commit that records the first payment; the second refund is made after it, by the refund
 * writer's own action. Whatever stops in between is finished by asking again: a redelivery of the shop refund or the refund cron. It is made
 * once (its key is the shop refund), and a request a person then withdraws is not made again.
 */
import { createHash } from 'node:crypto'

import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import type { db as appDb } from '@/lib/db'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { OWED_REST_TASK, owedRestTaskKey, raiseOwedRestTasks } from '@/lib/domain/returns/owed-rest-task'
import { owedRests, REST_DROPPED_EVENT, REST_EVENT_CODES, REST_OWED_EVENT, restKey, restName, type RestName } from '@/lib/domain/returns/owed-rest'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { finishSettledRefund, REFUND_SETTLED_NOT_QUEUED_WARNING } from '@/lib/domain/sales/refund-settlement'
import { REFUND_UNRESOLVED_ACCOUNTING_REFUSAL, type RefundRequestLine, type ReturnCaseRefundRequest } from '@/lib/domain/sales/refund-service'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'

type Client = typeof appDb

export type RestLine = {
  salesOrderLineId: string | null
  productId: string | null
  description: string
  shipping: boolean
  caseLineId: string | null
  totalForeign: number
  totalBase: number
}
/** `discount`: the share of the order discount the rest reverses, per tax rate where it was taxed per rate. */
export type RestIntent = RestName & {
  fromRefundId: string; actorId: string | null; lines: RestLine[]; discount?: Array<{ taxRateId: string | null; foreign: number; base: number }>
  /** What it comes to with VAT, where known when recorded: the task of a cancelled order says it. */
  grossForeign?: string
}

/**
 * How long a rest held back only by the earlier refund's unposted accounting counts as waiting. A journal of the nightly batch can take a day
 * and one missed night a second; after that something is stuck (or accounting sync is switched off) and it counts as failed.
 */
const REST_WAITS_FOR_ACCOUNTING_MS = 48 * 60 * 60 * 1000
const REST_WAITING = 'The request for the rest waits for the accounting of the earlier refund. IMS makes it by itself.'

async function readRestEvents(client: Pick<Client, 'returnCaseEvent'>, caseId: string) {
  return client.returnCaseEvent.findMany({
    where: { caseId, code: { in: [...REST_EVENT_CODES] } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    select: { code: true, data: true },
  })
}

/** The second requests of a case still to be made. Read only. */
export async function readOwedCaseRests(client: Pick<Client, 'returnCaseEvent'>, caseId: string): Promise<RestIntent[]> {
  return owedRests<RestIntent>(await readRestEvents(client, caseId))
}

/**
 * A PERSON DECIDES THAT THE REST IS NOT PAID. Nothing is booked. Under the refund writer's own locks, so it cannot cross a request
 * being made; a repeat changes nothing. The caller has checked `sales.refund`.
 */
export async function dropOwedCaseRest(input: RestName & { caseId: string; actorId: string | null }, client?: Client): Promise<'dropped' | 'already'> {
  const db = client ?? (await import('@/lib/db')).db
  if (!(await readReturnCasesEnabled(db))) throw new ReturnCaseError('switched_off', 'return cases are switched off')
  const found = await db.returnCase.findUnique({ where: { id: input.caseId }, select: { orderId: true } })
  if (!found) throw new ReturnCaseError('case_not_found', 'return case not found')
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    await lockSalesOrder(tx, found.orderId)
    const events = await readRestEvents(tx, input.caseId)
    const name = restName(input)
    if (events.some((event) => event.code === REST_DROPPED_EVENT && restName(event.data as RestName | null) === name)) return 'already'
    if (!owedRests<RestIntent>(events).some((intent) => restName(intent) === name)) {
      const made = events.some((event) => event.code === 'refund_requested' && (event.data as { key?: string } | null)?.key === restKey(name))
      throw new ReturnCaseError('refund_refused', made ? 'The rest has already been requested. Withdraw that request instead.' : 'This case has changed. Reload the page.')
    }
    // The task a cancelled order got for it is settled with it.
    await tx.wmsOperatorTask.updateMany({
      where: { orderId: found.orderId, connector: OWED_REST_TASK.connector, reason: OWED_REST_TASK.reason, externalOrderId: owedRestTaskKey(input.caseId, name), status: 'OPEN' },
      data: { status: 'DONE', doneAt: new Date(), doneBy: input.actorId },
    })
    await restageReturnCase(tx, input.caseId, { code: REST_DROPPED_EVENT, now: new Date(), actorId: input.actorId, data: input.wcRefundId === undefined ? { ref: name } : { wcRefundId: input.wcRefundId } })
    return 'dropped'
  }, { maxWait: 10_000, timeout: 30_000 })
}

/** Make them. `problem`: why one could not be made yet. `waiting`: every such one only waits for the earlier refund's accounting. */
export async function requestOwedCaseRestOutcome(client: Client, caseId: string, name?: number | string): Promise<{ problem?: string; waiting: boolean }> {
  const owed = (await readOwedCaseRests(client, caseId)).filter((intent) => name === undefined || restName(intent) === String(name))
  const problems: Array<{ problem: string; waiting: boolean }> = []
  for (const intent of owed) {
    const outcome = await requestRest(client, caseId, intent)
    if (outcome) problems.push(outcome)
  }
  const worst = problems.find((entry) => !entry.waiting) ?? problems[0]
  return { ...(worst ? { problem: worst.problem } : {}), waiting: problems.length > 0 && problems.every((entry) => entry.waiting) }
}

export async function requestOwedCaseRest(client: Client, caseId: string, name?: number | string): Promise<string | undefined> {
  return (await requestOwedCaseRestOutcome(client, caseId, name)).problem
}

async function requestRest(client: Client, caseId: string, intent: RestIntent): Promise<{ problem: string; waiting: boolean } | undefined> {
  const found = await client.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { orderId: true, number: true } })
  const lines: RefundRequestLine[] = intent.lines.map((line) => ({
    lineId: line.salesOrderLineId,
    productId: line.shipping ? null : line.productId,
    description: line.description,
    qty: 0,
    totalForeign: line.totalForeign,
    totalBase: line.totalBase,
    lineKind: line.shipping ? 'shipping' : 'sale',
  }))
  const key = restKey(restName(intent))
  const request: ReturnCaseRefundRequest = {
    discountable: lines.map(() => false),
    discountParts: intent.discount ?? [],
    check: async (tx) => ((await readOwedCaseRests(tx, caseId)).some((owed) => restName(owed) === restName(intent)) ? null : 'This refund has already been requested.'),
    apply: async (tx, created) => {
      await tx.salesOrderRefund.update({ where: { id: created.refundId }, data: { returnCaseId: caseId } })
      for (const [index, line] of intent.lines.entries()) {
        if (line.caseLineId) await tx.salesOrderRefundLine.update({ where: { id: created.lineIds[index]! }, data: { returnCaseLineId: line.caseLineId } })
      }
      await restageReturnCase(tx, caseId, {
        code: 'refund_requested',
        now: new Date(),
        actorId: intent.actorId,
        data: { key, fingerprint: createHash('sha256').update(key).digest('hex'), refundId: created.refundId, payBeforeSet: [] },
      })
    },
  }
  const { createRefund } = await import('@/app/actions/sales')
  const result = await createRefund(found.orderId, lines, `Return case ${found.number}`, undefined, {
    internalBypassToken: INTERNAL_ACTION_BYPASS,
    waitForPayment: true,
    enforcePerTargetBalances: true,
    returnCaseRequest: request,
  })
  if (result.success) return undefined
  // Read again under the refund writer's locks, so that a request being made at the same moment is seen before anything is said.
  const after = await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    await lockSalesOrder(tx, found.orderId)
    if (!(await readOwedCaseRests(tx, caseId)).some((owed) => restName(owed) === restName(intent))) return null
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: found.orderId }, select: { status: true } })
    // Cancelled some way that raised no task: raised now, so that the refusal's "the task on this order" is there.
    if (order.status === 'CANCELLED') await raiseOwedRestTasks(tx, found.orderId)
    const recorded = await tx.returnCaseEvent.findMany({ where: { caseId, code: REST_OWED_EVENT }, select: { at: true, data: true } })
    return { since: recorded.find((event) => restName(event.data as RestName | null) === restName(intent))?.at }
  }, { maxWait: 10_000, timeout: 30_000 })
  if (!after) return undefined
  if (result.error === REFUND_UNRESOLVED_ACCOUNTING_REFUSAL && after.since && Date.now() - after.since.getTime() < REST_WAITS_FOR_ACCOUNTING_MS) {
    return { problem: REST_WAITING, waiting: true }
  }
  // An unexpected fault carries the database's own text: it is in the activity log, and is not passed on.
  const why = 'transient' in result && result.transient ? 'something went wrong in IMS. IMS tries again by itself' : result.error ?? 'the refund was not created'
  return { problem: `The request for the rest is not made yet: ${why}`, waiting: false }
}

/** A later delivery of a shop refund that is linked already: finish what a stop after the link left undone. */
export async function finishCaseShopRefund(client: Client, wcRefundId: number): Promise<void> {
  // soft-delete exception: a deleted refund still holds its shop refund id; only a live one is finished.
  const held = await client.salesOrderRefund.findFirst({ where: { externalRefundId: wcRefundId, returnCaseId: { not: null }, deletedAt: null }, select: { id: true, returnCaseId: true } })
  if (!held) return
  await finishSettledRefund(client, held.id)
  await requestOwedCaseRest(client, held.returnCaseId!, wcRefundId)
}

/**
 * THE BACKSTOP, run by the refund cron: payments recorded whose entries were never queued, and second requests never made. A shop refund's
 * redelivery does the same, but a person's answer may have no redelivery.
 */
export async function finishCaseShopPayments(client?: Client): Promise<{ queued: number; requested: number; failed: number; waiting: number }> {
  const db = client ?? (await import('@/lib/db')).db
  const result = { queued: 0, requested: 0, failed: 0, waiting: 0 }
  // All of them, not a first batch: ones that keep failing would otherwise hide every newer or older one for good.
  const unqueued = await db.salesOrderRefund.findMany({
    where: { deletedAt: null, accountingRetryRequired: true, accountingWarning: REFUND_SETTLED_NOT_QUEUED_WARNING },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true },
  })
  // One that throws is counted and left for the next run; it stops no other.
  const failed = (what: string, error: unknown) => {
    console.error(`[case-shop-payment] ${what} could not be finished`, error)
    result.failed += 1
  }
  for (const { id } of unqueued) {
    try {
      if (await finishSettledRefund(db, id)) result.failed += 1
      else result.queued += 1
    } catch (error) {
      failed(`refund ${id}`, error)
    }
  }
  const intents = await db.returnCaseEvent.findMany({ where: { code: REST_OWED_EVENT }, orderBy: { at: 'asc' }, distinct: ['caseId'], select: { caseId: true } })
  for (const { caseId } of intents) {
    try {
      const owed = await readOwedCaseRests(db, caseId)
      if (owed.length === 0) continue
      const outcome = await requestOwedCaseRestOutcome(db, caseId)
      if (!outcome.problem) result.requested += owed.length
      else if (outcome.waiting) result.waiting += 1
      else result.failed += 1
    } catch (error) {
      failed(`the rest of return case ${caseId}`, error)
    }
  }
  return result
}

