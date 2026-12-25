import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

// A notification without an addressee is internal: a SUPPLIER session neither receives it nor marks it read.

const ROWS = [
  { id: 'own-supplier', userId: 'u1', read: false },
  { id: 'broadcast', userId: null, read: false },
]
let role = 'SUPPLIER'
const receipts: Array<{ notificationId: string; userId: string }> = []

type Where = { id?: { in: string[] }; userId?: string | null; OR?: Array<{ userId: string | null }> }
function select(where: Where) {
  return ROWS.filter((row) =>
    (!where.id || where.id.in.includes(row.id))
    && (where.userId === undefined || row.userId === where.userId)
    && (!where.OR || where.OR.some((clause) => clause.userId === row.userId)))
}

mock.module('@/lib/auth', { namedExports: { auth: async () => ({ user: { id: 'u1', role } }) } })
mock.module('@/lib/release-notifications', { namedExports: { ensureCurrentReleaseNotification: async () => {} } })
mock.module('@/lib/domain/needs-attention/loader', { namedExports: { announceNeedsAttentionThrottled: async () => {} } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      notification: {
        findMany: async ({ where }: { where: Where }) => select(where),
        count: async ({ where }: { where: Where }) => select(where).length,
        updateMany: async () => ({ count: 0 }),
      },
      notificationReadReceipt: {
        findMany: async () => [],
        createMany: async ({ data }: { data: typeof receipts }) => {
          receipts.push(...data)
          return { count: data.length }
        },
      },
    },
  },
})

async function get(): Promise<{ notifications: Array<{ id: string }>; unreadCount: number }> {
  const { GET } = await import('@/app/api/notifications/route')
  return (await GET()).json()
}

async function patch(body: unknown) {
  const { PATCH } = await import('@/app/api/notifications/route')
  return PATCH(new NextRequest('http://ims.test/api/notifications', { method: 'PATCH', body: JSON.stringify(body) }))
}

test('a supplier receives only its own notifications, and the unread count agrees', async () => {
  role = 'SUPPLIER'
  const body = await get()
  assert.deepEqual(body.notifications.map((n) => n.id), ['own-supplier'])
  assert.equal(body.unreadCount, 1)
})

for (const body of [{ all: true }, { ids: ['broadcast'] }]) {
  test(`a supplier cannot mark a broadcast read with ${JSON.stringify(body)}`, async () => {
    role = 'SUPPLIER'
    receipts.length = 0
    assert.equal((await patch(body)).status, 200)
    assert.deepEqual(receipts, [])
  })
}

test('an internal role still receives broadcasts and can mark them read', async () => {
  role = 'READONLY'
  receipts.length = 0
  const body = await get()
  assert.deepEqual(body.notifications.map((n) => n.id), ['own-supplier', 'broadcast'])
  assert.equal(body.unreadCount, 2)
  await patch({ all: true })
  await patch({ ids: ['broadcast'] })
  assert.deepEqual(receipts.map((r) => r.notificationId), ['broadcast', 'broadcast'])
})
