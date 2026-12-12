import { db } from '@/lib/db'
import { ERASURE_RECORD_ACTION, LEGACY_PENDING_LEGAL_VERDICT, computeAccountingRetainUntil, identityFreeOrderToken, type AccountingRetention, type ErasureWarehouseSummary } from './erasure-record'

/**
 * THE READ-ONLY VIEW OF THE ERASURE RECORDS (Settings > Erasure records): what an operator or an auditor reads to see that an erasure was done, when, under which
 * trigger, how much was reached, and what each external system still holds. It shows ONLY the fields the record itself is allowed to carry (see erasure-record.ts):
 * request id, dates, trigger, counts, per-system verdicts and the warehouse's open orders by surrogate order id and warehouse order number. It reads no customer or
 * order column, so there is no erased value it could display, and it shows the customer's surrogate id only as the record's own key.
 */
export type ErasureRecordRow = {
  /** The activity-log row's own id: the pagination cursor. */
  logId: string
  requestId: string
  erasedAt: string
  trigger: string
  customerId: string | null
  orderCount: number
  counts: Record<string, number>
  systems: Record<string, string>
  warehouse: ErasureWarehouseSummary | null
  /** Delete-by date of the ledger's copy. Stored on new records; derived (erasure date + 6 years) for a record written under the old pending verdict. */
  retention?: { accounting?: AccountingRetention }
}

/** A stored order entry, re-validated on READ too: records written before the token rule, or by hand, never put a free-text number on the page. */
function listedOrder(o: Record<string, unknown>): { orderId: string; warehouseOrderNumber: string | null; numberWithheld?: boolean } {
  const token = identityFreeOrderToken(o.warehouseOrderNumber)
  const present = typeof o.warehouseOrderNumber === 'string' && o.warehouseOrderNumber !== ''
  return { orderId: String(o.orderId ?? ''), warehouseOrderNumber: token, ...(present && !token ? { numberWithheld: true } : o.numberWithheld === true ? { numberWithheld: true } : {}) }
}

function computeLegacyRetainUntil(erasedAt: Date): string {
  return computeAccountingRetainUntil({ documentDate: erasedAt, financialYearEnd: null }).retainUntil
}

/** A stored retention block, re-validated on READ: only a real calendar day and a known basis reach the page. */
function readAccountingRetention(v: unknown): AccountingRetention | undefined {
  if (!isObject(v) || !isObject(v.accounting)) return undefined
  const { retainUntil, basis } = v.accounting
  if (typeof retainUntil !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(retainUntil) || new Date(`${retainUntil}T00:00:00Z`).toISOString().slice(0, 10) !== retainUntil) return undefined
  if (basis !== 'financial-year-end' && basis !== 'document-date' && basis !== 'erasure-date') return undefined
  return { retainUntil, basis }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A record's metadata, read defensively: records written before a field existed lack it. Anything that is not the expected scalar shape is dropped. */
export function readErasureRecord(metadata: unknown, fallbackDate: Date, logId = ''): ErasureRecordRow | null {
  if (!isObject(metadata) || typeof metadata.requestId !== 'string') return null
  const numbers = (v: unknown): Record<string, number> => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number')) as Record<string, number> : {})
  const strings = (v: unknown): Record<string, string> => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'string')) as Record<string, string> : {})
  const w = isObject(metadata.warehouse) ? metadata.warehouse : null
  const warehouse: ErasureWarehouseSummary | null = w
    ? {
        linkedOrders: Number(w.linkedOrders) || 0, despatched: Number(w.despatched) || 0, open: Number(w.open) || 0, cancelled: Number(w.cancelled) || 0,
        notPushed: Number(w.notPushed) || 0, ambiguous: Number(w.ambiguous) || 0, merged: Number(w.merged) || 0,
        openOrders: Array.isArray(w.openOrders)
          ? w.openOrders.filter(isObject).map((o) => listedOrder(o))
          : [],
        ambiguousOrders: Array.isArray(w.ambiguousOrders) ? w.ambiguousOrders.filter(isObject).map((o) => listedOrder(o)) : [],
      }
    : null
  const erasedAt = typeof metadata.erasedAt === 'string' ? metadata.erasedAt : fallbackDate.toISOString()
  const systems = strings(metadata.systems)
  // A record is a proof and is never rewritten. One filed under the old "refused pending legal advice" verdict is READ as the final retained verdict (owner ruling
  // 2026-12-12). Its documents' dates were not kept, so the delete-by date is the erasure date + 6 years: never earlier than the true date, so never too soon.
  let legacyRetention: AccountingRetention | undefined
  if (systems.accounting === LEGACY_PENDING_LEGAL_VERDICT) {
    systems.accounting = 'retained-legal-obligation'
    const at = new Date(erasedAt)
    if (!Number.isNaN(at.getTime())) legacyRetention = { retainUntil: computeLegacyRetainUntil(at), basis: 'erasure-date' }
  }
  const stored = readAccountingRetention(metadata.retention)
  const accounting = stored ?? legacyRetention
  return {
    logId,
    requestId: metadata.requestId,
    erasedAt,
    trigger: typeof metadata.trigger === 'string' ? metadata.trigger : 'unknown',
    customerId: typeof metadata.customerId === 'string' ? metadata.customerId : null,
    orderCount: Array.isArray(metadata.orderIds) ? metadata.orderIds.length : 0,
    counts: numbers(metadata.counts),
    systems,
    warehouse,
    ...(accounting ? { retention: { accounting } } : {}),
  }
}

export const ERASURE_RECORD_PAGE_SIZE = 50

export type ErasureRecordQuery = {
  /** Only records that still leave warehouse orders to handle by hand (open or ambiguous). */
  onlyObligations?: boolean
  /** Look one record up by its request id. */
  requestId?: string
  /** The `nextCursor` of the previous page. */
  cursor?: string
  limit?: number
}

export type ErasureRecordPage = {
  rows: Array<ErasureRecordRow & { orderNumbers: Record<string, string> }>
  /** Pass back as `cursor` for the next (older) page; null on the last page. */
  nextCursor: string | null
}

/**
 * One page of records, newest first, keyset-paged by the log row's own id (so a page never skips or repeats a row), optionally filtered to the records with open or
 * ambiguous warehouse orders, or to one request id. Nothing is dropped silently: an older record is always reachable by paging, by the filter or by its request id.
 * The IMS order NUMBERS of the listed warehouse orders are read for display (an order number identifies an order, not a person).
 */
export async function listErasureRecords(query: ErasureRecordQuery = {}): Promise<ErasureRecordPage> {
  const limit = Math.min(Math.max(query.limit ?? ERASURE_RECORD_PAGE_SIZE, 1), 200)
  const where = {
    action: ERASURE_RECORD_ACTION,
    ...(query.requestId ? { metadata: { path: ['requestId'], equals: query.requestId } } : {}),
    ...(query.onlyObligations ? { OR: [{ metadata: { path: ['warehouse', 'open'], gt: 0 } }, { metadata: { path: ['warehouse', 'ambiguous'], gt: 0 } }] } : {}),
  }
  const rows = await db.activityLog.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: { id: true, metadata: true, createdAt: true },
  })
  const page = rows.slice(0, limit)
  const records = page.map((r) => readErasureRecord(r.metadata, r.createdAt, r.id)).filter((r): r is ErasureRecordRow => r !== null)
  const ids = [...new Set(records.flatMap((r) => [...(r.warehouse?.openOrders ?? []), ...(r.warehouse?.ambiguousOrders ?? [])].map((o) => o.orderId)))]
  const numbers = ids.length === 0 ? [] : await db.salesOrder.findMany({ where: { id: { in: ids } }, select: { id: true, orderNumber: true } })
  const byId = Object.fromEntries(numbers.map((o) => [o.id, identityFreeOrderToken(o.orderNumber)] as const).filter((e): e is readonly [string, string] => e[1] !== null))
  return {
    rows: records.map((r) => {
      const mine = [...(r.warehouse?.openOrders ?? []), ...(r.warehouse?.ambiguousOrders ?? [])].map((o) => o.orderId)
      return { ...r, orderNumbers: Object.fromEntries(mine.filter((id) => byId[id]).map((id) => [id, byId[id]!])) }
    }),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  }
}
