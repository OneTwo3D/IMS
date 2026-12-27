import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { PARALLEL_DRAFT_PAYLOAD_KEY } from '@/lib/domain/accounting/parallel-draft-invoice'
import { OUTBOUND_GRANT_ENV } from '@/lib/security/outbound-write-hold-constants'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '@/lib/security/producer-disposition-constants'

/**
 * generateInvoiceNumber and a FAILED sales invoice entry (no database, no network). A retry re-sends the entry's stored payload, so the order
 * with no number yet must record the number that payload carries, not a newly minted one. The action is the real one; the database is a fake
 * that applies the query's status filter to the rows of each case.
 */

type Row = { status: string; invoiceNumber: string; createdAt: string; externalTransactionId?: string; connector?: string; draft?: boolean }

let rows: Row[] = []
let deletedIds: string[] = []
let otherOrderNumbers: string[] = []
let recorded: string | null = null
let minted = 0

/** The next number of the invoice counter (the year is today's). */
const MINTED = /^INV-\d{4}-00100$/

function statusMatches(where: { OR?: Array<{ status?: unknown }>; status?: unknown }, status: string): boolean {
  const clause = (c: unknown): boolean => c === undefined || c === status || Boolean((c as { in?: string[] }).in?.includes(status))
  return where.OR ? where.OR.some((c) => clause(c.status)) : clause(where.status)
}

const tx = {
  returnCase: { findMany: async () => [] },
  // The order lock and the counter read ignore their rows; the count of other orders holding a number (lower() on both sides) is answered.
  $queryRaw: async (query: TemplateStringsArray | { strings: string[] }, ...values: unknown[]) => ((Array.isArray(query) ? query : (query as { strings: string[] }).strings).join('').includes('lower("invoiceNumber")')
    ? [{ n: otherOrderNumbers.filter((held) => held.toLowerCase() === String(values[0]).toLowerCase()).length }]
    : []),
  $executeRaw: async () => 0,
  setting: { findUnique: async () => ({ value: '99' }), upsert: async () => { minted += 1 } },
  salesOrder: {
    findUnique: async () => ({ externalOrderNumber: null, orderNumber: 'SO-1', invoiceNumber: null, accountingInvoiceId: null, isQuote: false, shoppingLinks: [] }),
    update: async ({ data }: { data: { invoiceNumber: string } }) => { recorded = data.invoiceNumber },
  },
  accountingSyncLog: {
    findMany: async ({ where, orderBy }: { where: Parameters<typeof statusMatches>[0]; orderBy?: { createdAt?: string } }) => rows
      .filter((row) => statusMatches(where, row.status))
      // Unsorted unless asked: the action relies on newest first.
      .sort((a, b) => (orderBy?.createdAt === 'desc' ? b.createdAt.localeCompare(a.createdAt) : 0))
      .map((row) => ({
        status: row.status,
        connector: row.connector ?? 'xero',
        createdAt: new Date(row.createdAt),
        externalTransactionId: row.externalTransactionId ?? null,
        payload: { invoiceNumber: row.invoiceNumber, ...(row.draft ? { [PARALLEL_DRAFT_PAYLOAD_KEY]: { version: 1, prefix: 'IMS-', sourceInvoiceNumber: 'X' } } : {}) },
      })),
  },
  accountingDocumentDeletion: { findMany: async () => deletedIds.map((externalDocumentId) => ({ externalDocumentId })) },
}

let mocked = false
async function attempt() {
  if (!mocked) {
    mock.module('@/lib/db', { namedExports: { db: { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } } })
    mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
    mock.module('@/lib/auth/server', { namedExports: { ...(await import('@/lib/auth/server')), requirePermission: async () => ({ user: { id: 'u-1' } }) } })
    mock.module('@/app/actions/company', { namedExports: { getNumberingFormats: async () => ({ inv_prefix: 'INV-' }) } })
    mocked = true
  }
  const { generateInvoiceNumber } = await import('@/app/actions/sales')
  return generateInvoiceNumber('so-1', { skipLog: true })
}

async function generate(): Promise<string | undefined> {
  const result = await attempt()
  assert.equal(result.success, true, result.error)
  assert.equal(result.invoiceNumber, recorded, 'the returned number is the one written')
  return result.invoiceNumber
}

function reset(next: Row[], options: { deleted?: string[]; otherOrders?: string[] } = {}) {
  rows = next
  deletedIds = options.deleted ?? []
  otherOrderNumbers = options.otherOrders ?? []
  recorded = null
  minted = 0
}

const failed = (invoiceNumber: string, createdAt = '2026-12-01T10:00:00Z', extra: Partial<Row> = {}): Row => ({ status: 'FAILED', invoiceNumber, createdAt, ...extra })

test('a FAILED entry keeps its number: it is recorded and nothing is minted', async () => {
  reset([failed('INV-SO-1')])
  assert.equal(await generate(), 'INV-SO-1')
  assert.equal(minted, 0)
})

test('among FAILED entries the newest wins', async () => {
  reset([failed('INV-OLD', '2026-12-01T10:00:00Z'), failed('INV-NEW', '2026-12-02T10:00:00Z')])
  assert.equal(await generate(), 'INV-NEW')
})

test('a queued or posted entry takes precedence over a FAILED one, even a newer one', async () => {
  for (const status of ['PENDING', 'PROCESSING', 'SYNCED']) {
    reset([{ status, invoiceNumber: 'INV-LIVE', createdAt: '2026-12-01T10:00:00Z' }, failed('INV-FAILED', '2026-12-02T10:00:00Z')])
    assert.equal(await generate(), 'INV-LIVE', status)
  }
})

test('a FAILED entry superseded by a newer posted invoice that was since deleted is not adopted', async () => {
  reset([failed('INV-OLD', '2026-12-01T10:00:00Z'), { status: 'SYNCED', invoiceNumber: 'INV-GONE', createdAt: '2026-12-02T10:00:00Z', externalTransactionId: 'x-1' }], { deleted: ['x-1'] })
  assert.match(await generate() ?? '', MINTED)
})

test('a FAILED entry whose document was deleted is not adopted', async () => {
  reset([failed('INV-SO-1', undefined, { externalTransactionId: 'x-1' })], { deleted: ['x-1'] })
  assert.match(await generate() ?? '', MINTED)
})

test('a FAILED parallel-phase draft is not adopted', async () => {
  reset([failed('IMS-INV-SO-1', undefined, { draft: true })])
  assert.match(await generate() ?? '', MINTED)
})

test('a CANCELLED entry is not adopted', async () => {
  reset([{ status: 'CANCELLED', invoiceNumber: 'INV-SO-1', createdAt: '2026-12-01T10:00:00Z' }])
  assert.match(await generate() ?? '', MINTED)
})

test('a FAILED entry of a connector this build no longer has is not adopted: nothing can retry it', async () => {
  reset([failed('INV-SO-1', undefined, { connector: 'quickbooks' })])
  assert.match(await generate() ?? '', MINTED)
})

test('a FAILED entry from before the live-from cut-off is not adopted: no retry will send it', async () => {
  const values = {
    [PRODUCER_HOLD_ENFORCED_ENV]: 'xero',
    [OUTBOUND_GRANT_ENV.xero]: '11111111-2222-3333-4444-555555555555',
    [PRODUCER_CUTOFF_ENV.xero]: '2026-12-05T00:00:00Z',
  }
  const saved = Object.keys(values).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, values)
  try {
    reset([failed('INV-SO-1', '2026-12-01T10:00:00Z')])
    assert.match(await generate() ?? '', MINTED)
    reset([failed('INV-SO-1', '2026-12-06T10:00:00Z')])
    assert.equal(await generate(), 'INV-SO-1', 'created after the cut-off: still retryable')
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('a FAILED entry number already recorded on another order is refused: neither written a second time nor replaced by a minted one', async () => {
  for (const held of ['INV-00007', 'inv-00007']) {
    reset([failed('INV-00007')], { otherOrders: [held] })
    const result = await attempt()
    assert.equal(result.success, false, held)
    assert.match(result.error ?? '', /INV-00007, which is already recorded on another order/)
    assert.match(result.error ?? '', /settle the failed entry on the Sync page/)
    assert.equal(minted, 0)
    assert.equal(recorded, null)
  }
})
