import { z } from 'zod'
import { db } from '@/lib/db'
import { requirePermission } from '@/lib/auth/server'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { CATALOGUE_SELECT, toCatalogueItem } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 500
/** `syncedAt` is set this far back, so a change still committing while the page was read is fetched again next time. */
const SYNC_OVERLAP_MS = 5_000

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

  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`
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
    syncedAt: new Date(now.getTime() - SYNC_OVERLAP_MS).toISOString(),
  }
})
