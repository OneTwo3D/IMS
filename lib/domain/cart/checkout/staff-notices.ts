import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { notifyInTransaction } from '@/lib/notifications'
import type { Money } from '../quote/types'

/**
 * WHAT THE WEBSHOP TELLS STAFF BY NOTIFICATION (docs/cart-engine.md, "Recovery"): a checkout that is flagged, once for each flag and code, and a
 * payment with a reference that no checkout holds, once for each. A notice names the checkout or the payment, never the person.
 */

const UNKNOWN = 'cart_payment_unknown_reference'
const TOLD = 'cart_payment_unknown_reference_told'
/** A notification may come before the start of its payment is stored, so a reference is unknown only once it still is after this long. */
export const UNKNOWN_REFERENCE_WAIT_MINUTES = 10
const UNKNOWN_REFERENCE_KEPT_DAYS = 7

const activeAdmins = (tx: Prisma.TransactionClient) => tx.user.findMany({ where: { role: 'ADMIN', active: true }, orderBy: { id: 'asc' }, select: { id: true } })

/** One notice for each of them, in the transaction that records that they were told. */
async function tellAdmins(tx: Prisma.TransactionClient, admins: { id: string }[], title: string, message: string): Promise<void> {
  for (const admin of admins) await notifyInTransaction(tx, { userId: admin.id, type: 'warning', title, message, actionUrl: '/sync/exceptions#cart-checkouts' })
}

/**
 * Tells of every flag staff have not been told of, the oldest first, whoever set it. `attention_told_at` is taken by compare-and-set and the
 * notices are written in one transaction, so two runs tell once, and a flag is marked only when every active administrator has its notice.
 * Without an active administrator nothing is written. Whoever changes a flag's code empties the mark.
 */
export async function tellOfFlaggedCheckouts(now: Date, limit: number, each: <T extends { id: string }>(rows: T[], handle: (row: T) => Promise<void>) => Promise<void>, noAdmin: () => void = () => {}): Promise<void> {
  const untold = await db.cartCheckout.findMany({
    where: { needsAttentionAt: { not: null }, attentionToldAt: null, settledByHandAt: null },
    orderBy: [{ needsAttentionAt: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { id: true, lastErrorCode: true },
  })
  await each(untold, (row) => db.$transaction(async (tx) => {
    const admins = await activeAdmins(tx)
    if (admins.length === 0) return noAdmin()
    const taken = await tx.cartCheckout.updateMany({
      where: { id: row.id, needsAttentionAt: { not: null }, attentionToldAt: null, settledByHandAt: null, lastErrorCode: row.lastErrorCode },
      data: { attentionToldAt: now },
    })
    if (taken.count !== 1) return
    await tellAdmins(
      tx, admins,
      'Webshop checkout needs a check',
      `Webshop checkout ${row.id} needs a check by staff. Look it up in Sync, Exceptions, and compare it with the payment provider. It is not tried again automatically.`,
    )
  }))
}

export type UnknownPayment = { provider: string; reference: string; amount: Money; currency: string }

const keyOf = (provider: string, reference: string) => `${provider}:${reference}`

/** One writer at a time for one provider and reference. */
async function lockReference(tx: Prisma.TransactionClient, key: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cart_unknown_reference:${key}`}))`
}

/**
 * The notice, once: not where staff were told, or where a checkout has the reference by now. The entry that they were told and the notices are
 * one transaction; without an active administrator neither is written.
 */
async function tellOfUnknownReference(key: string, noAdmin: () => void = () => {}): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockReference(tx, key)
    const about = { entityType: 'SYSTEM' as const, entityId: key }
    if ((await tx.activityLog.count({ where: { ...about, action: TOLD } })) > 0) return
    const first = await tx.activityLog.findFirst({ where: { ...about, action: UNKNOWN }, orderBy: { createdAt: 'asc' }, select: { metadata: true } })
    if (!first) return
    const said = first.metadata as unknown as UnknownPayment
    if ((await tx.cartCheckout.count({ where: { paymentReference: said.reference, paymentProvider: said.provider } })) > 0) return
    const admins = await activeAdmins(tx)
    if (admins.length === 0) return noAdmin()
    await logActivityInTransaction(tx, {
      userId: null, ...about, action: TOLD, tag: 'sales', level: 'WARNING',
      description: `Staff were told of a webshop payment that no checkout holds: reference ${said.reference}.`,
      metadata: { ...said },
    })
    await tellAdmins(
      tx, admins,
      'Webshop payment without a checkout',
      `The payment provider ${said.provider} reports a payment of ${said.amount} ${said.currency} with reference ${said.reference}, which no webshop checkout holds. Look it up at the payment provider and refund it there if there is no order for it.`,
    )
  })
}

/**
 * A signed notification of an authorised payment with a reference no checkout of the provider holds. The first one writes an activity entry; staff
 * are told when it is repeated ten minutes or more later, or by the recovery job then.
 */
export async function noteUnknownPayment(payment: UnknownPayment, now: Date): Promise<void> {
  const key = keyOf(payment.provider, payment.reference)
  const since = await db.$transaction(async (tx) => {
    await lockReference(tx, key)
    const first = await tx.activityLog.findFirst({ where: { entityType: 'SYSTEM', entityId: key, action: UNKNOWN }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
    if (first) return first.createdAt
    await logActivityInTransaction(tx, {
      userId: null, entityType: 'SYSTEM', entityId: key, action: UNKNOWN, tag: 'sales', level: 'INFO',
      description: `A webshop payment notification named a reference that no checkout holds: ${payment.reference}.`,
      metadata: { ...payment },
    })
    return null
  })
  if (!since || since.getTime() > now.getTime() - UNKNOWN_REFERENCE_WAIT_MINUTES * 60_000) return
  try {
    await tellOfUnknownReference(key)
  } catch (error) {
    // The notification is answered as it is without the notice; the next one, or the job, tells.
    console.error(`[cart] notice of an unknown payment failed: ${error instanceof Error ? error.name : 'unknown'}`)
  }
}

/** For the job: the entries of the last seven days that are old enough, not told and still unknown, the oldest first. */
export async function tellOfUnknownReferences(now: Date, limit: number, each: <T extends { id: string }>(rows: T[], handle: (row: T) => Promise<void>) => Promise<void>, noAdmin: () => void = () => {}): Promise<void> {
  const oldest = new Date(now.getTime() - UNKNOWN_REFERENCE_KEPT_DAYS * 24 * 60 * 60_000)
  const newest = new Date(now.getTime() - UNKNOWN_REFERENCE_WAIT_MINUTES * 60_000)
  const due = await db.$queryRaw<{ id: string }[]>`
    SELECT a."entityId" AS "id" FROM "activity_logs" a
    WHERE a."entityType" = 'SYSTEM' AND a."action" = ${UNKNOWN}
      AND a."createdAt" BETWEEN (${oldest}::timestamptz AT TIME ZONE 'UTC') AND (${newest}::timestamptz AT TIME ZONE 'UTC')
      AND NOT EXISTS (SELECT 1 FROM "activity_logs" t WHERE t."entityType" = 'SYSTEM' AND t."entityId" = a."entityId" AND t."action" = ${TOLD})
      AND NOT EXISTS (SELECT 1 FROM "cart_checkouts" c WHERE c."payment_reference" = a."metadata" ->> 'reference' AND c."payment_provider" = a."metadata" ->> 'provider')
    ORDER BY a."createdAt" LIMIT ${limit}`
  await each(due, (row) => tellOfUnknownReference(row.id, noAdmin))
}
