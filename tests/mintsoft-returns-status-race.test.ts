import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Changing a returns-inbox status must not overwrite RESTOCKED. The action reads the row, then writes:
 * a restock that commits between the two used to be overwritten by an unconditional update, which let
 * a second restock add the stock again. Drives the REAL action over a fake row.
 */
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'user-1' } }),
    requireFreshPermission: async () => ({ user: { id: 'user-1' } }),
    requireFreshAdmin: async () => ({ user: { id: 'user-1' } }),
    requireAdmin: async () => ({ user: { id: 'user-1' } }),
    requireInternalUser: async () => ({ user: { id: 'user-1' } }),
    requireRole: async () => ({ user: { id: 'user-1' } }),
    freshAuthFailureResult: () => null,
  },
})
const logs: string[] = []
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action: string }) => { logs.push(entry.action) },
    logActivityPersisted: async () => true,
    redactActivityLogText: (text: string) => text,
    sanitizeActivityLogMetadata: (value: unknown) => value,
  },
})

type Row = { id: string; connector: string; externalReturnId: string; status: string; resolvedAt?: Date | null; firstClosedAt?: Date | null }
let row: Row
let restockLandsBeforeWrite = false
const transactionOptions: unknown[] = []
const db = {
  wmsReturnsInbox: {
    findFirst: async () => ({ ...row }),
    // Honours the status predicate the way Postgres does after waiting on the restock's row lock.
    updateMany: async (args: { where: { id: string; status?: { not: string }; firstClosedAt?: null }; data: Record<string, unknown> }) => {
      if (restockLandsBeforeWrite) row.status = 'RESTOCKED'
      if (args.where.status && row.status === args.where.status.not) return { count: 0 }
      // The first-close stamp: only when the row has none yet (a null guard), like Postgres evaluates it.
      if (args.where.firstClosedAt === null && row.firstClosedAt != null) return { count: 0 }
      // Applies only the keys in data, so a stamp that carries just firstClosedAt leaves the status alone.
      Object.assign(row, args.data)
      return { count: 1 }
    },
    // The old unconditional write.
    update: async (args: { data: Record<string, unknown> }) => {
      if (restockLandsBeforeWrite) row.status = 'RESTOCKED'
      Object.assign(row, { status: args.data.status })
      return row
    },
  },
}
// The action writes the status and the first-close stamp in one transaction; the fake runs the callback against itself.
;(db as unknown as { $transaction: unknown }).$transaction = async (fn: (tx: unknown) => unknown, options?: unknown) => {
  transactionOptions.push(options)
  return fn(db)
}
mock.module('@/lib/db', { namedExports: { db } })

const ID = 'ckabcdefghijklmnopqrstuv0'

test('a status change that loses the race to a restock does not overwrite RESTOCKED', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING' }
  restockLandsBeforeWrite = true
  logs.length = 0
  const result = await updateMintsoftReturnInboxStatus(ID, 'DISMISSED')
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /already been restocked/)
  assert.equal(row.status, 'RESTOCKED')
  assert.deepEqual(logs, [], 'no status change is logged for a write that did not happen')
})

test('without a race the status change still lands', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING' }
  restockLandsBeforeWrite = false
  const result = await updateMintsoftReturnInboxStatus(ID, 'DISMISSED')
  assert.equal(result.success, true)
  assert.equal(row.status, 'DISMISSED')
})

test('a close status stamps the first close inside the transaction, and the first close wins', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
  restockLandsBeforeWrite = false
  transactionOptions.length = 0
  const first = await updateMintsoftReturnInboxStatus(ID, 'REPLACED')
  assert.equal(first.success, true)
  assert.equal(row.status, 'REPLACED', 'the stamp must not wipe the status')
  const stampedAt = row.firstClosedAt
  assert.ok(stampedAt instanceof Date, 'a close stamps firstClosedAt')
  assert.deepEqual(transactionOptions, [{ maxWait: 5000, timeout: 15000 }])
  await new Promise((resolve) => setTimeout(resolve, 5))
  const second = await updateMintsoftReturnInboxStatus(ID, 'REFUNDED_ONLY')
  assert.equal(second.success, true)
  assert.equal(row.status, 'REFUNDED_ONLY')
  assert.equal(row.firstClosedAt, stampedAt, 'a later close keeps the first close time')
})

test('the stamp runs inside the transaction, not after it', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
  restockLandsBeforeWrite = false
  let inside = false
  let stampedInside = false
  const original = (db as unknown as { $transaction: (fn: (tx: unknown) => unknown, options?: unknown) => unknown }).$transaction
  ;(db as unknown as { $transaction: unknown }).$transaction = async (fn: (tx: unknown) => unknown, options?: unknown) => {
    inside = true
    try { return await original(fn, options) } finally { stampedInside = row.firstClosedAt != null; inside = false }
  }
  try {
    await updateMintsoftReturnInboxStatus(ID, 'REFUNDED_ONLY')
  } finally {
    ;(db as unknown as { $transaction: unknown }).$transaction = original
  }
  assert.equal(inside, false)
  assert.equal(stampedInside, true, 'firstClosedAt is already set when the transaction ends')
})

test('a non-close status stamps nothing, and a restock that wins stamps nothing', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
  restockLandsBeforeWrite = false
  await updateMintsoftReturnInboxStatus(ID, 'DISMISSED')
  assert.equal(row.firstClosedAt, null)
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
  restockLandsBeforeWrite = true
  const lost = await updateMintsoftReturnInboxStatus(ID, 'REPLACED')
  assert.equal(lost.success, false)
  assert.equal(row.firstClosedAt, null)
})

for (const code of ['P2028', 'P2034']) {
  test(`a transaction ${code} returns the friendly result, not a throw`, async () => {
    const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
    const { Prisma } = await import('@/app/generated/prisma/client')
    row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
    restockLandsBeforeWrite = false
    const original = (db as unknown as { $transaction: unknown }).$transaction
    ;(db as unknown as { $transaction: unknown }).$transaction = async () => {
      throw new Prisma.PrismaClientKnownRequestError('transaction failed', { code, clientVersion: 'test' })
    }
    try {
      const result = await updateMintsoftReturnInboxStatus(ID, 'REPLACED')
      assert.equal(result.success, false)
      assert.match(result.error ?? '', /database was busy/)
    } finally {
      ;(db as unknown as { $transaction: unknown }).$transaction = original
    }
  })
}

test('any other database error is still thrown', async () => {
  const { updateMintsoftReturnInboxStatus } = await import('@/app/actions/mintsoft-sync')
  const { Prisma } = await import('@/app/generated/prisma/client')
  row = { id: ID, connector: 'mintsoft', externalReturnId: 'R1', status: 'PENDING', firstClosedAt: null }
  restockLandsBeforeWrite = false
  const original = (db as unknown as { $transaction: unknown }).$transaction
  ;(db as unknown as { $transaction: unknown }).$transaction = async () => {
    throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
  }
  try {
    await assert.rejects(() => updateMintsoftReturnInboxStatus(ID, 'REPLACED'), { code: 'P2002' })
  } finally {
    ;(db as unknown as { $transaction: unknown }).$transaction = original
  }
})
