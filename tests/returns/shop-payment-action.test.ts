/** The action that answers a shop payment on a return case: who may, how recent the sign-in, and that nothing is done before that. */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const asked: string[] = []
let stale = false
const calls: unknown[] = []
const failure = { success: false, error: 'Sign in again.', code: 'fresh_auth_required', reason: 'stale' }

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async (permission: string) => {
      asked.push(permission)
      if (stale) throw new Error('stale')
      return { user: { id: 'u', role: 'ADMIN' } }
    },
    freshAuthFailureResult: (error: unknown) => ((error as Error).message === 'stale' ? failure : null),
    requirePermission: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
  },
})
mock.module('@/lib/domain/returns/switch', { namedExports: { readReturnCasesEnabled: async () => true, RETURN_CASES_SWITCH_KEY: 'return_cases_enabled' } })
mock.module('@/lib/domain/returns/case-shop-payment', { namedExports: { answerCaseShopPayment: async (_db: unknown, input: unknown) => { calls.push(input); return { alreadyAnswered: true } } } })
mock.module('@/lib/db', { namedExports: { db: { returnCase: { findUniqueOrThrow: async () => ({ orderId: 'o', number: 'RC-1', decidedAt: new Date() }) } } } })

test('answering needs a recent sign-in with the refund right', async () => {
  const { answerCaseShopPaymentAction } = await import('@/app/actions/return-cases')
  const input = { parkId: 'p', refundId: 'r', answer: 'PAID_THIS' as const }
  stale = true
  assert.deepEqual(await answerCaseShopPaymentAction('c', input), { ...failure, error: 'Sign in again to do this. Nothing was changed.' })
  assert.deepEqual([asked, calls], [['sales.refund'], []])
  stale = false
  assert.deepEqual(await answerCaseShopPaymentAction('c', input), { success: true, caseId: 'c' })
  assert.deepEqual(calls, [{ caseId: 'c', parkId: 'p', refundId: 'r', answer: 'PAID_THIS', actorId: 'u' }])
})
