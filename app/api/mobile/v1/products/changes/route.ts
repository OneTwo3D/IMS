import { z } from 'zod'
import { db } from '@/lib/db'
import { requirePermission } from '@/lib/auth/server'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { CATALOGUE_SELECT, toCatalogueItem } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 500
/** `syncedAt` is always at least this far back, to cover small clock differences. */
const SYNC_OVERLAP_MS = 5_000
/** The overlap used while some other database session's transaction start cannot be read. */
const BLIND_OVERLAP_MS = 15 * 60_000

/**
 * The next `since`. It must be read BEFORE the page. A change the page cannot see belongs to a transaction that is still open
 * now or starts later, and its `updatedAt` is not earlier than that transaction's start, so the watermark goes back to the
 * oldest open transaction of this database. `updatedAt` is written with the application's clock and transaction starts with
 * the database's, so an application clock that is behind moves the watermark back by the difference. PostgreSQL hides
 * `xact_start` of another role's session; such a session forces the wide overlap.
 */
async function syncWatermark(): Promise<Date> {
  const [row] = await db.$queryRaw<{ now: Date; oldest: Date | null; hidden: boolean }[]>`
    SELECT clock_timestamp() AS now,
           min(xact_start) FILTER (WHERE backend_type = 'client backend') AS oldest,
           coalesce(bool_or(query = '<insufficient privilege>'), false) AS hidden
      FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()`
  const dbNow = row.now.getTime()
  const appBehind = Math.max(0, dbNow - Date.now())
  const from = Math.min(dbNow - (row.hidden ? BLIND_OVERLAP_MS : 0), row.oldest?.getTime() ?? dbNow)
  return new Date(from - appBehind - SYNC_OVERLAP_MS)
}

const isoTime = z.iso.datetime({ offset: true })

function parseTime(value: string): Date {
  const parsed = isoTime.safeParse(value)
  if (!parsed.success) throw new MobileApiError(400, 'invalid', 'since and cursor must come from an ISO time with a zone.')
  return new Date(parsed.data)
}

export const GET = mobileRoute({}, async (req) => {
  await requirePermission('inventory')
  const query = new URL(req.url).searchParams
  const since = query.get('since') ? parseTime(query.get('since')!) : null
  const cursor = query.get('cursor')
  let after: { updatedAt: Date; id: string } | null = null
  if (cursor) {
    const [time, id, ...rest] = cursor.split('|')
    if (!time || !id || rest.length > 0) throw new MobileApiError(400, 'invalid', 'The cursor is not valid.')
    after = { updatedAt: parseTime(time), id }
  }

  const syncedAt = await syncWatermark()
  const rows = await db.product.findMany({
    where: {
      AND: [
        since ? { updatedAt: { gt: since } } : {},
        after ? { OR: [{ updatedAt: { gt: after.updatedAt } }, { updatedAt: after.updatedAt, id: { gt: after.id } }] } : {},
      ],
    },
    select: { ...CATALOGUE_SELECT, updatedAt: true },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: PAGE_SIZE + 1,
  })
  const page = rows.slice(0, PAGE_SIZE)
  const last = page[page.length - 1]
  return {
    items: page.map(toCatalogueItem),
    nextCursor: rows.length > PAGE_SIZE ? `${last.updatedAt.toISOString()}|${last.id}` : null,
    syncedAt: syncedAt.toISOString(),
  }
})
