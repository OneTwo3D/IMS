import { randomUUID } from 'node:crypto'
import { Prisma } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import { WC_SETTINGS_VERSION_KEY, WC_SYNC_ADVISORY_LOCK_KEY } from '../sync-lock'
import { WC_HELD_STATUS_SET, type DirtyOrderSnapshot, type HeldLine } from './stock-held-orders'

/**
 * THE DIRTY-ORDER RECORD. The covered-history boundary (stock-held-orders.ts) lets the stock guard omit an old completed order because IMS
 * holds its allocation. When IMS then deletes the order or releases/reduces its allocation, a stock push offers the freed units and restores
 * what WooCommerce already sold. Rotating the boundary would force an exhaustive completed read, which on a store past the walk ceiling can
 * never complete, so instead the released ORDER is recorded here, in the same transaction as the release, and the guard re-fetches exactly
 * those orders by id on every run (the boundary keeps bounding the bulk read). Shipping is not recorded: dispatch consumes the reservation
 * through the shipment, available stock does not rise.
 *
 * Call it INSIDE the releasing transaction; for a delete, BEFORE the order (and its link) is removed, which is where the WooCommerce order id
 * is captured. An order with no WooCommerce link is not recorded: WooCommerce holds nothing for it.
 */
export async function markWcOrderDirtyForStockGuard(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const link = await tx.shoppingOrderLink.findFirst({
    where: { orderId, connector: 'woocommerce' },
    select: { externalOrderId: true },
  })
  if (!link) return
  // The order id belongs to the store bound NOW: the entry carries the connection generation, so a later rebind (which retires the entries of
  // the old generation in its own transaction) can never leave it charging another store's order. A stale snapshot from an older generation is
  // dropped when the entry is re-bound.
  const version = (await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY }, select: { value: true } }))?.value ?? '0'
  const token = randomUUID()
  const existing = await tx.wcStockDirtyOrder.findUnique({ where: { wcOrderId: link.externalOrderId }, select: { syncVersion: true } })
  const sameStore = existing?.syncVersion === version
  await tx.wcStockDirtyOrder.upsert({
    where: { wcOrderId: link.externalOrderId },
    create: { wcOrderId: link.externalOrderId, orderId, token, syncVersion: version },
    update: { orderId, token, releasedAt: new Date(), syncVersion: version, deletedConfirmedAt: null, ...(sameStore ? {} : { lines: Prisma.DbNull, lineStatus: null, checkedAt: null }) },
  })
}

type DirtyDb = { $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T> }

/** A stored snapshot read back, or null when it is not a well-formed list of lines (then the entry counts as never read). */
export function parseDirtySnapshot(lines: unknown, status: string | null): { status: string; lines: HeldLine[] } | null {
  if (!Array.isArray(lines) || !status) return null
  const out: HeldLine[] = []
  for (const l of lines as Array<Record<string, unknown>>) {
    const quantity = Number(l?.quantity)
    if (!Number.isFinite(quantity)) return null
    out.push({ productId: Number(l.productId) || 0, variationId: Number(l.variationId) || 0, sku: typeof l.sku === 'string' ? l.sku : '', quantity })
  }
  return { status, lines: out }
}

/** The entries of the CURRENT generation, never-read first and then least recently read (see DIRTY ORDERS in stock-held-orders.ts). */
export async function loadDirtyOrdersForGuard(database: Pick<typeof db, 'wcStockDirtyOrder'>, syncVersion: string) {
  return database.wcStockDirtyOrder.findMany({
    where: { syncVersion },
    orderBy: [{ checkedAt: { sort: 'asc', nulls: 'first' } }, { releasedAt: 'asc' }, { id: 'asc' }],
    select: { wcOrderId: true, token: true, lines: true, lineStatus: true, checkedAt: true, deletedConfirmedAt: true },
  })
}

/**
 * Write back what a guard run learned, under the credential-mutation lock and ONLY if the connection generation is still the one the run began
 * under (a run for a store that has since been rebound writes nothing; the rebind itself retires the old generation's entries in its own
 * transaction, and any left by a release that raced it are removed here). Each write is a compare-and-set on the entry's token, so a release
 * made during the run replaces the token and is never cleared or overwritten. Returns false when the generation moved.
 */
export async function commitDirtyOrderOutcome(
  database: DirtyDb,
  syncVersion: string,
  outcome: { tokenOf: ReadonlyMap<string, string>; settled: readonly string[]; refreshed: readonly DirtyOrderSnapshot[]; deletedConfirmed?: readonly string[]; deletedFlagCleared?: readonly string[]; byIdAsked?: readonly string[] },
): Promise<boolean> {
  return database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const current = (await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY }, select: { value: true } }))?.value ?? '0'
    if (current !== syncVersion) return false
    await tx.wcStockDirtyOrder.deleteMany({ where: { syncVersion: { not: current } } })
    for (const wcOrderId of outcome.settled) {
      const token = outcome.tokenOf.get(wcOrderId)
      if (token !== undefined) await tx.wcStockDirtyOrder.deleteMany({ where: { wcOrderId, token, syncVersion } })
    }
    const now = new Date()
    for (const r of outcome.refreshed) {
      const token = outcome.tokenOf.get(r.wcOrderId)
      if (token === undefined) continue
      await tx.wcStockDirtyOrder.updateMany({
        where: { wcOrderId: r.wcOrderId, token, syncVersion },
        data: { lines: r.lines as unknown as Prisma.InputJsonValue, lineStatus: r.status, checkedAt: now },
      })
    }
    // A confirmed "no such order" is only RECORDED (compare-and-set on the token, first confirmation wins): the entry keeps holding positive
    // pushes until an operator confirms the deletion (confirmWcDirtyOrderDeleted), because nothing here may clear it automatically.
    for (const wcOrderId of outcome.deletedConfirmed ?? []) {
      const token = outcome.tokenOf.get(wcOrderId)
      if (token === undefined) continue
      await tx.wcStockDirtyOrder.updateMany({ where: { wcOrderId, token, syncVersion, deletedConfirmedAt: null }, data: { deletedConfirmedAt: now } })
    }
    // WooCommerce returned a flagged order live after all: it exists, so the flag goes (token CAS).
    for (const wcOrderId of outcome.deletedFlagCleared ?? []) {
      const token = outcome.tokenOf.get(wcOrderId)
      if (token === undefined) continue
      await tx.wcStockDirtyOrder.updateMany({ where: { wcOrderId, token, syncVersion }, data: { deletedConfirmedAt: null } })
    }
    // Asked by id without a confirmed 404 (a trashed order, a failed read): stamp it checked so the by-id budget rotates to the others.
    for (const wcOrderId of outcome.byIdAsked ?? []) {
      const token = outcome.tokenOf.get(wcOrderId)
      if (token === undefined) continue
      await tx.wcStockDirtyOrder.updateMany({ where: { wcOrderId, token, syncVersion, deletedConfirmedAt: null }, data: { checkedAt: now } })
    }
    return true
  })
}

/**
 * Whether clearing an entry needs the operator's units acknowledgement. A snapshot's status is one the guard charges (on-hold, processing,
 * completed: WooCommerce took the units off and deleting the order does not give them back), and a never-read entry's status is unknown, so both
 * need it. Only a status the guard does not charge (WooCommerce already restored the stock) clears on the single confirm.
 */
export function dirtyOrderNeedsUnitsAcknowledgement(status: string | null): boolean {
  return status === null || WC_HELD_STATUS_SET.has(status)
}

export type ConfirmDeletedResult = { ok: true; wcOrderId: string; orderId: string } | { ok: false; error: string }

/**
 * THE OPERATOR'S "CONFIRMED DELETED IN WOOCOMMERCE". Clears a dirty entry the guard flagged after a by-id read answered "no such order", so the
 * positive stock pushes it was holding resume. Nothing else ever clears such an entry. ADMIN only (checked here as well as by the action, so no
 * caller can skip it); refused unless the entry is flagged; the audit row is written in the same transaction as the delete (a failed audit
 * aborts the clear). The delete is a compare-and-set on the token, so an order IMS released again meanwhile (which resets the flag) is kept.
 */
export async function confirmWcDirtyOrderDeleted(
  database: DirtyDb,
  input: { id: string; actor: { id: string; role: string }; /** The operator's second acknowledgement: the units are physically back in stock or IMS stock was corrected by an adjustment. */ acknowledgedUnitsBack?: boolean },
): Promise<ConfirmDeletedResult> {
  if (input.actor.role !== 'ADMIN') return { ok: false, error: 'Only an administrator can confirm that a WooCommerce order was deleted.' }
  const { logActivityInTransaction } = await import('@/lib/activity-log')
  return database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const row = await tx.wcStockDirtyOrder.findUnique({ where: { id: input.id } })
    const currentVersion = (await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY }, select: { value: true } }))?.value ?? '0'
    if (row && row.syncVersion !== currentVersion) return { ok: false as const, error: 'This entry belongs to a previous WooCommerce connection and no longer charges anything. Reload the page.' }
    if (!row) return { ok: false as const, error: 'This entry no longer exists (it may already have been confirmed).' }
    if (row.deletedConfirmedAt === null) return { ok: false as const, error: 'IMS has not confirmed that WooCommerce answers "no such order" for this entry, so it cannot be cleared here.' }
    const snapshot = parseDirtySnapshot(row.lines, row.lineStatus)
    const ackRequired = dirtyOrderNeedsUnitsAcknowledgement(snapshot?.status ?? null)
    if (ackRequired && input.acknowledgedUnitsBack !== true) {
      return { ok: false as const, error: `WooCommerce last showed this order as ${snapshot?.status ?? 'unknown (never read)'}: its units are not given back by deleting it. Confirm that the units are physically back in stock, or that IMS stock was corrected by a stock adjustment, before clearing it.` }
    }
    const removed = await tx.wcStockDirtyOrder.deleteMany({ where: { id: row.id, token: row.token, deletedConfirmedAt: { not: null } } })
    if (removed.count !== 1) return { ok: false as const, error: 'This entry changed while you were confirming it. Reload the page and check it again.' }
    await logActivityInTransaction(tx, {
      userId: input.actor.id,
      entityType: 'SYNC',
      entityId: row.wcOrderId,
      action: 'wc_stock_dirty_order_confirmed_deleted',
      tag: 'sync',
      level: 'WARNING',
      description: `Operator confirmed WooCommerce order ${row.wcOrderId} (IMS order ${row.orderId}) is deleted in WooCommerce; its stock-guard hold was cleared and positive stock pushes no longer wait on it`,
      metadata: { snapshotStatus: snapshot?.status ?? null, snapshotLines: snapshot?.lines.map((l) => ({ sku: l.sku, productId: l.productId, variationId: l.variationId, quantity: l.quantity })) ?? null, unitsAcknowledgedBack: ackRequired ? true : null, acknowledgementRequired: ackRequired, wcOrderId: row.wcOrderId, orderId: row.orderId, releasedAt: row.releasedAt.toISOString(), deletedConfirmedAt: row.deletedConfirmedAt.toISOString() },
    })
    return { ok: true as const, wcOrderId: row.wcOrderId, orderId: row.orderId }
  })
}

/** Entries of the current connection generation that a by-id read confirmed WooCommerce no longer has (awaiting an administrator). */
export async function countConfirmedDeletedDirtyOrders(database: Pick<typeof db, 'wcStockDirtyOrder' | 'setting'>): Promise<number> {
  const version = (await database.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY }, select: { value: true } }))?.value ?? '0'
  return database.wcStockDirtyOrder.count({ where: { syncVersion: version, deletedConfirmedAt: { not: null } } })
}
