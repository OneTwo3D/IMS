import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ABANDONED_ASN_CREATE_JOB_ERROR,
  ABANDONED_ASN_CREATE_JOB_MS,
  failAbandonedAsnCreateJobs,
} from '@/lib/domain/wms/abandoned-asn-create-job'

type Row = { id: string; type: string; status: string; startedAt: Date; finishedAt: Date | null; summary: unknown }
type Where = { id?: string; type?: string; status?: string; startedAt?: { lt: Date } }

const NOW = new Date('2026-12-01T12:00:00Z')
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo)

function matches(row: Row, where: Where) {
  return (where.id === undefined || row.id === where.id)
    && (where.type === undefined || row.type === where.type)
    && (where.status === undefined || row.status === where.status)
    && (where.startedAt === undefined || row.startedAt < where.startedAt.lt)
}

/** Only `wmsSyncJob` exists on it, so touching any other table would throw. */
function fakeClient(rows: Row[], afterRead: () => void = () => {}) {
  const client = {
    wmsSyncJob: {
      findMany: async ({ where }: { where: Where }) => {
        const found = rows.filter((row) => matches(row, where)).map((row) => ({ ...row }))
        afterRead()
        return found
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hit = rows.filter((row) => matches(row, where))
        hit.forEach((row) => Object.assign(row, data))
        return { count: hit.length }
      },
    },
  }
  return client as unknown as Parameters<typeof failAbandonedAsnCreateJobs>[0]
}

function row(id: string, over: Partial<Row> = {}): Row {
  return { id, type: 'ASN_CREATE', status: 'RUNNING', startedAt: at(ABANDONED_ASN_CREATE_JOB_MS + 1), finishedAt: null, summary: { poId: id }, ...over }
}

test('only an old, still RUNNING ASN create run is marked failed, keeping what it was for', async () => {
  const rows = [
    row('old'),
    row('young', { startedAt: at(ABANDONED_ASN_CREATE_JOB_MS - 1) }),
    row('done', { status: 'SUCCEEDED' }),
    row('stock', { type: 'STOCK_SYNC' }),
  ]
  const untouched = structuredClone(rows.slice(1))

  assert.equal(await failAbandonedAsnCreateJobs(fakeClient(rows), NOW), 1)

  assert.deepEqual(
    { status: rows[0].status, finishedAt: rows[0].finishedAt, summary: rows[0].summary },
    { status: 'FAILED', finishedAt: NOW, summary: { poId: 'old', error: ABANDONED_ASN_CREATE_JOB_ERROR } },
  )
  assert.deepEqual(rows.slice(1), untouched)
})

test('a run that finishes between the read and the write keeps its own outcome', async () => {
  const rows = [row('late')]
  const client = fakeClient(rows, () => Object.assign(rows[0], { status: 'SUCCEEDED' }))

  assert.equal(await failAbandonedAsnCreateJobs(client, NOW), 0)
  assert.equal(rows[0].status, 'SUCCEEDED')
  assert.deepEqual(rows[0].summary, { poId: 'late' })
})

test('a run with no summary, or one that is not an object, gets the reason alone', async () => {
  const rows = [row('null', { summary: null }), row('list', { summary: ['x'] }), row('text', { summary: 'x' })]
  assert.equal(await failAbandonedAsnCreateJobs(fakeClient(rows), NOW), 3)
  for (const { id, summary } of rows) assert.deepEqual(summary, { error: ABANDONED_ASN_CREATE_JOB_ERROR }, id)
})
