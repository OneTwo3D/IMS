import { hasPermission, type Permission } from '@/lib/permissions'
import { NEEDS_ATTENTION_CATEGORIES } from './categories'
import {
  ANNOUNCE_BATCH_LIMIT,
  ID_PAGE_SIZE,
  SCAN_PAGES_PER_PASS,
  listOpenAfter,
  stillOpenAmong,
  type AnnouncedCategoryKey,
  type SourceDeps,
} from './sources'
import { SYNC_SECTIONS, activeSyncSectionHref, type SyncSection } from './sync-sections'

/**
 * Bell notifications for the failure categories that did not notify before. One notification per
 * category per pass, only for rows that have not been announced.
 *
 * STATE. One row per announced item in `needs_attention_announcements` (category, source id), unique
 * on that pair. It is a set of ids rather than a high-water mark because no source here has a
 * monotonic "became failed" timestamp: a FAILED accounting row, a blocked push link or a paused
 * receipt is an EXISTING row that changes state, so its id or createdAt is never newer than a mark
 * when it fails again. The announcements whose source row is no longer open are deleted, so the
 * same row failing again is announced again. There is no cap: the table grows with the open set and
 * shrinks as it clears.
 *
 * BOUNDED PASS. A pass reads at most SCAN_PAGES_PER_PASS pages (ID_PAGE_SIZE ids each) of the open set
 * and of the announcement table per category, and announces at most ANNOUNCE_BATCH_LIMIT rows, so its
 * cost does not grow with the backlog. The open sets are Prisma predicates shared with the dashboards
 * (a different table and WHERE per category) and an announcement is a polymorphic (category, id) pair,
 * so no single SQL anti-join can state "open and not announced". Each source is instead read in id
 * order a bounded window at a time, starting at a per-category cursor that remembers where the previous
 * pass stopped and wraps round to the start. A set that fits the budget is covered in full by every
 * pass, exactly as before; a larger one is covered over successive passes, so a row that turns open
 * behind the cursor waits one lap. The cursors live in process memory: they only choose where to read
 * next, never what is true, so losing one on restart costs a rescan, nothing else. A category's cursor
 * moves past unannounced rows only after their notification committed, so rows that could not be
 * announced (no eligible recipient, a failed insert) are read again by the next pass.
 *
 * EXACTLY ONCE. In ONE transaction: INSERT the batch ... ON CONFLICT DO NOTHING RETURNING the rows
 * actually inserted, then write the notifications for those rows only. Of two concurrent passes the
 * second blocks on the unique key until the first commits, then inserts nothing and notifies nobody.
 * If the notification insert fails the announcement rows roll back with it, so the next pass retries
 * every recipient; nothing is marked announced unless every recipient's row was written.
 *
 * NOT covered here, deliberately, because they already bell at the transition: dispatch-sweep dead
 * letters / quarantines / withdrawal holds, the order-reconcile and watchdog sweeps, and the systemic
 * failure incidents.
 */
type AnnounceSpec = {
  key: AnnouncedCategoryKey
  title: string
  /** `count` is the number of newly seen rows; `atLeast` is true when the batch limit hid more. */
  message: (count: string) => string
  actionUrl: string
  /** A section of the active connector's /sync panel; the link is then built from the active connector. */
  section?: SyncSection
}

const n = (count: string, one: string, many: string) => (count === '1' ? one : many)

export const ANNOUNCE_SPECS: readonly AnnounceSpec[] = [
  {
    key: 'wmsPushBlocked',
    title: 'Warehouse order push blocked',
    message: (c) => `${c} ${n(c, 'order has', 'orders have')} not reached the warehouse and will not fulfil until resolved.`,
    actionUrl: '/sync/exceptions#wms-push-blocked',
  },
  {
    key: 'refundParks',
    title: 'WooCommerce refund parked',
    message: (c) => `${c} ${n(c, 'refund was', 'refunds were')} parked because IMS could not apply ${n(c, 'it', 'them')}.`,
    actionUrl: '/sync/exceptions#refund-parks',
  },
  {
    key: 'failedAccounting',
    title: 'Accounting sync failed',
    message: (c) => `${c} accounting sync ${n(c, 'row', 'rows')} failed after retries. Nothing re-drives them on its own.`,
    actionUrl: '/sync',
    section: SYNC_SECTIONS.failedAccounting,
  },
  {
    key: 'receiptReviews',
    title: 'Warehouse receipt paused for review',
    message: (c) => `${c} booked-in ${n(c, 'callback is', 'callbacks are')} paused before stock updates.`,
    actionUrl: '/sync',
    section: SYNC_SECTIONS.receiptReviews,
  },
  {
    key: 'stockDiscrepancies',
    title: 'Stock discrepancy opened',
    message: (c) => `${c} new warehouse stock ${n(c, 'discrepancy', 'discrepancies')}.`,
    actionUrl: '/sync',
    section: SYNC_SECTIONS.stockDiscrepancies,
  },
]

type AnnouncementTable = {
  findMany(args: {
    where: { category: string; sourceId: { in: string[] } | { gt: string; lte?: string } }
    select: { sourceId: true }
    orderBy?: { sourceId: 'asc' }
    take?: number
  }): Promise<Array<{ sourceId: string }>>
}

/** What one announcement transaction can do; the Prisma transaction client satisfies it. */
export type AnnounceTx = {
  needsAttentionAnnouncement: {
    /** INSERT ... ON CONFLICT DO NOTHING RETURNING: only the rows this call actually inserted come back. */
    createManyAndReturn(args: {
      data: Array<{ category: string; sourceId: string }>
      skipDuplicates: true
      select: { sourceId: true }
    }): Promise<Array<{ sourceId: string }>>
  }
  user: {
    findMany(args: { where: { active: true }; select: { id: true; role: true } }): Promise<Array<{ id: string; role: string }>>
  }
  notification: {
    createMany(args: {
      data: Array<{ userId: string; type: 'warning'; title: string; message: string; actionUrl: string }>
    }): Promise<{ count: number }>
  }
}

export type AnnounceDb = {
  needsAttentionAnnouncement: AnnouncementTable & {
    deleteMany(args: { where: { category: string; sourceId: { in: string[] } } }): Promise<{ count: number }>
  }
  $transaction<T>(fn: (tx: AnnounceTx) => Promise<T>): Promise<T>
}

/** Where the previous pass stopped, per scan (null = start from the beginning). */
export type ScanCursors = Map<string, string | null>
const processCursors: ScanCursors = new Map()

export type AnnounceDeps = SourceDeps & {
  db: SourceDeps['db'] & AnnounceDb
  /** Defaults to a process-wide map; tests pass their own to start from a clean slate. */
  cursors?: ScanCursors
}

function permissionFor(key: AnnouncedCategoryKey): Permission {
  const category = NEEDS_ATTENTION_CATEGORIES.find((c) => c.key === key)
  if (!category) throw new Error(`No needs-attention category for ${key}`)
  return category.permission
}

export type AnnounceResult = {
  /** Categories that produced a notification this run. */
  announced: AnnouncedCategoryKey[]
  /** Categories whose read or write failed; nothing was claimed, so they are retried next run. */
  failed: AnnouncedCategoryKey[]
}

export async function announceNeedsAttention(deps: AnnounceDeps): Promise<AnnounceResult> {
  const result: AnnounceResult = { announced: [], failed: [] }
  for (const spec of ANNOUNCE_SPECS) {
    try {
      if (await announceOne(deps, spec)) result.announced.push(spec.key)
    } catch (error) {
      console.error(`[needs-attention] announcing ${spec.key} failed:`, error)
      result.failed.push(spec.key)
    }
  }
  return result
}

/**
 * Delete the announcements whose source row is no longer open, reading at most SCAN_PAGES_PER_PASS pages
 * of the announcement table (so deleting at most that many pages of rows) starting after `start` and
 * wrapping to the beginning. Returns the cursor for the next pass.
 */
async function pruneCleared(deps: AnnounceDeps, key: AnnouncedCategoryKey, start: string | null): Promise<string | null> {
  const table = deps.db.needsAttentionAnnouncement
  let after = start ?? ''
  let wrapped = false
  for (let pages = 0; pages < SCAN_PAGES_PER_PASS; pages += 1) {
    const page: Array<{ sourceId: string }> = await table.findMany({
      where: { category: key, sourceId: wrapped && start !== null ? { gt: after, lte: start } : { gt: after } },
      select: { sourceId: true },
      orderBy: { sourceId: 'asc' },
      take: ID_PAGE_SIZE,
    })
    if (page.length > 0) {
      const ids = page.map((r) => r.sourceId)
      const open = new Set(await stillOpenAmong(deps, key, ids))
      const gone = ids.filter((id) => !open.has(id))
      if (gone.length > 0) await table.deleteMany({ where: { category: key, sourceId: { in: gone } } })
      after = ids[ids.length - 1]
    }
    if (page.length < ID_PAGE_SIZE) {
      // End of the table: wrap once to cover what lies at or before where this pass started.
      if (wrapped || start === null) return null
      wrapped = true
      after = ''
    }
  }
  return after === '' ? null : after
}

type Unannounced = { fresh: string[]; next: string | null }

/**
 * Open rows with no announcement, oldest id first, at most `limit`, reading at most SCAN_PAGES_PER_PASS
 * pages of the open set starting after `start` and wrapping to the beginning. `next` is the cursor to
 * adopt once these rows are announced: just after the last row taken, or after the last page read.
 */
async function findUnannounced(deps: AnnounceDeps, key: AnnouncedCategoryKey, limit: number, start: string | null): Promise<Unannounced> {
  const fresh: string[] = []
  let after = start
  let next = start
  let wrapped = false
  for (let pages = 0; pages < SCAN_PAGES_PER_PASS && fresh.length < limit; pages += 1) {
    const page = await listOpenAfter(deps, key, after, ID_PAGE_SIZE, wrapped ? start : null)
    if (page.length > 0) {
      const known = new Set(
        (await deps.db.needsAttentionAnnouncement.findMany({
          where: { category: key, sourceId: { in: page } },
          select: { sourceId: true },
        })).map((r) => r.sourceId),
      )
      for (const id of page) {
        if (known.has(id)) continue
        fresh.push(id)
        if (fresh.length >= limit) return { fresh, next: id }
      }
      after = page[page.length - 1]
      next = after
    }
    if (page.length < ID_PAGE_SIZE) {
      // End of the open set: wrap once to cover what lies at or before where this pass started.
      if (wrapped || start === null) return { fresh, next: null }
      wrapped = true
      after = null
      next = null
    }
  }
  return { fresh, next }
}

async function announceOne(deps: AnnounceDeps, spec: AnnounceSpec): Promise<boolean> {
  const cursors = deps.cursors ?? processCursors
  const pruneKey = `prune:${spec.key}`
  const scanKey = `scan:${spec.key}`
  cursors.set(pruneKey, await pruneCleared(deps, spec.key, cursors.get(pruneKey) ?? null))
  const { fresh, next } = await findUnannounced(deps, spec.key, ANNOUNCE_BATCH_LIMIT, cursors.get(scanKey) ?? null)
  if (fresh.length === 0) {
    cursors.set(scanKey, next)
    return false
  }

  const permission = permissionFor(spec.key)
  // Read before the transaction, like the open set the rows came from.
  const actionUrl = spec.section
    ? activeSyncSectionHref(
        { accounting: await deps.activeAccountingConnector(), wms: await deps.activeWmsConnector() },
        spec.section,
      )
    : spec.actionUrl

  const announced = await deps.db.$transaction(async (tx) => {
    // Recipients are read inside the transaction. None means nobody can be told: write nothing, so the
    // rows stay unannounced until someone eligible exists.
    const users = await tx.user.findMany({ where: { active: true }, select: { id: true, role: true } })
    const recipients = users.filter((u) => hasPermission(u.role, permission))
    if (recipients.length === 0) return false

    const inserted = await tx.needsAttentionAnnouncement.createManyAndReturn({
      data: fresh.map((sourceId) => ({ category: spec.key, sourceId })),
      skipDuplicates: true,
      select: { sourceId: true },
    })
    // A concurrent pass announced these first: it sent the notification, so this one sends nothing.
    if (inserted.length === 0) return false

    const count = `${inserted.length}${inserted.length >= ANNOUNCE_BATCH_LIMIT ? '+' : ''}`
    const message = spec.message(count)
    // One statement for every recipient, in the same transaction as the announcement rows: if it throws,
    // they roll back with it and the next pass retries all of them.
    await tx.notification.createMany({
      data: recipients.map((u) => ({
        userId: u.id,
        type: 'warning' as const,
        title: spec.title,
        message,
        actionUrl,
      })),
    })
    return true
  })
  // Only a committed announcement moves the cursor past these rows (see BOUNDED PASS).
  if (announced) cursors.set(scanKey, next)
  return announced
}
