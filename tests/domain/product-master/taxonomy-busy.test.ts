import assert from 'node:assert/strict'
import test from 'node:test'

/** A save that the database ended for another one says `busy` (repeat it), never `conflict`; any other error stays an error. No database: the transaction is replaced. */
test('a deadlock, a serialisation failure and a lock not to be had are answered busy', async () => {
  process.env.DATABASE_URL ??= 'postgresql://nobody@127.0.0.1:1/none'
  const { db } = await import('@/lib/db')
  const { done, transaction } = await import('@/lib/domain/product-master/taxonomy/common')
  const real = db.$transaction
  const failing = (error: unknown) => {
    Object.assign(db, { $transaction: async () => { throw error } })
    return transaction(async () => done)
  }
  try {
    for (const error of [{ code: '40P01' }, { code: 'P2034' }, { code: '55P03' }, { meta: { code: '55P03' } }]) {
      const result = await failing(error)
      assert.equal(result.ok ? 'ok' : result.code, 'busy', JSON.stringify(error))
    }
    await assert.rejects(failing(new Error('something else')), /something else/)
  } finally {
    Object.assign(db, { $transaction: real })
  }
})
