/**
 * "THE REST FOLLOWS": the shop paid less than a case asked, and a second request is made for the difference, waiting for its own payment.
 *
 * The intention is written on the case in the same commit that records the first payment; the second refund is made after it, by the refund
 * writer's own action. Whatever stops in between is finished by asking again: a redelivery of the shop refund or the refund cron. It is made
 * once (its key is the shop refund), and a request a person then withdraws is not made again.
 */
import { createHash } from 'node:crypto'

import type { db as appDb } from '@/lib/db'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { SHOP_REFUND_REST_EVENT } from '@/lib/domain/sales/shop-refund-case-link'
import { finishSettledRefund, REFUND_SETTLED_NOT_QUEUED_WARNING } from '@/lib/domain/sales/refund-settlement'
import type { RefundRequestLine, ReturnCaseRefundRequest } from '@/lib/domain/sales/refund-service'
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
export type RestIntent = { wcRefundId: number; fromRefundId: string; actorId: string | null; lines: RestLine[]; discount?: Array<{ taxRateId: string | null; foreign: number; base: number }> }

const keyOf = (wcRefundId: number) => `rest:${wcRefundId}`

async function readRest(client: Pick<Client, 'returnCaseEvent'>, caseId: string) {
  const events = await client.returnCaseEvent.findMany({
    where: { caseId, code: { in: [SHOP_REFUND_REST_EVENT, 'refund_requested'] } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    select: { code: true, data: true },
  })
  const made = new Set(events.filter((event) => event.code === 'refund_requested').map((event) => (event.data as { key?: string } | null)?.key))
  const intents = events.filter((event) => event.code === SHOP_REFUND_REST_EVENT).map((event) => event.data as unknown as RestIntent)
  return { intents, owed: intents.filter((intent) => !made.has(keyOf(intent.wcRefundId))) }
}

/** The second requests of a case still to be made. Read only. */
export async function readOwedCaseRests(client: Pick<Client, 'returnCaseEvent'>, caseId: string): Promise<RestIntent[]> {
  return (await readRest(client, caseId)).owed
}

/** Make them. Returns why one could not be made yet, or undefined. */
export async function requestOwedCaseRest(client: Client, caseId: string, wcRefundId?: number): Promise<string | undefined> {
  const owed = (await readOwedCaseRests(client, caseId)).filter((intent) => wcRefundId === undefined || intent.wcRefundId === wcRefundId)
  let problem: string | undefined
  for (const intent of owed) problem = await requestRest(client, caseId, intent) ?? problem
  return problem
}

async function requestRest(client: Client, caseId: string, intent: RestIntent): Promise<string | undefined> {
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
  const key = keyOf(intent.wcRefundId)
  const request: ReturnCaseRefundRequest = {
    discountable: lines.map(() => false),
    discountParts: intent.discount ?? [],
    check: async (tx) => ((await readOwedCaseRests(tx, caseId)).some((owed) => owed.wcRefundId === intent.wcRefundId) ? null : 'This refund has already been requested.'),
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
  if (!(await readOwedCaseRests(client, caseId)).some((owed) => owed.wcRefundId === intent.wcRefundId)) return undefined
  return `The request for the rest is not made yet: ${result.error ?? 'the refund was not created'}`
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
export async function finishCaseShopPayments(client?: Client): Promise<{ queued: number; requested: number; failed: number }> {
  const db = client ?? (await import('@/lib/db')).db
  const result = { queued: 0, requested: 0, failed: 0 }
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
  const intents = await db.returnCaseEvent.findMany({ where: { code: SHOP_REFUND_REST_EVENT }, orderBy: { at: 'asc' }, distinct: ['caseId'], select: { caseId: true } })
  for (const { caseId } of intents) {
    try {
      const owed = await readOwedCaseRests(db, caseId)
      if (owed.length === 0) continue
      if (await requestOwedCaseRest(db, caseId)) result.failed += 1
      else result.requested += owed.length
    } catch (error) {
      failed(`the rest of return case ${caseId}`, error)
    }
  }
  return result
}

