/** The cron backstop of recorded shop payments: what keeps failing does not hide what is newer or older than it. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { finishCaseShopPayments } from '@/lib/domain/returns/case-shop-payment-rest'

type Args = { where?: Record<string, unknown>; take?: number; distinct?: string[] }

const page = <T>(rows: T[], args: Args) => rows.slice(0, args.take ?? rows.length)

test('twenty-five refunds whose entries cannot be queued do not stop the newer one from being tried', async () => {
  const refunds = Array.from({ length: 26 }, (_, index) => ({ id: `refund-${index}` }))
  const tried: string[] = []
  const client = {
    salesOrderRefund: {
      findMany: async (args: Args) => page(refunds, args),
      findFirst: async ({ where }: { where: { id: string } }) => {
        tried.push(where.id)
        if (where.id !== 'refund-25') throw new Error('cannot queue')
        return null
      },
    },
    returnCaseEvent: { findMany: async () => [] },
  }
  const result = await finishCaseShopPayments(client as never)
  assert.deepEqual([tried.length, result.queued, result.failed], [26, 1, 25])
})

test('a second request still owed is tried however many newer ones there are, and one that throws stops no other', async () => {
  // 250 cases have their second request; the oldest one still owes it, and so does one in the middle that fails.
  const events = Array.from({ length: 250 }, (_, index) => ({ caseId: `case-${index}` }))
  const owes = new Set(['case-120', 'case-249'])
  const asked: string[] = []
  const client = {
    salesOrderRefund: { findMany: async () => [] },
    returnCaseEvent: {
      findMany: async (args: Args & { where: { caseId?: string } }) => {
        const caseId = args.where.caseId
        if (!caseId) return page(events, args)
        const intent = { code: 'shop_refund_rest', data: { wcRefundId: 1, lines: [] } }
        const { SHOP_REFUND_REST_EVENT } = await import('@/lib/domain/sales/shop-refund-case-link')
        return [{ ...intent, code: SHOP_REFUND_REST_EVENT }, ...(owes.has(caseId) ? [] : [{ code: 'refund_requested', data: { key: 'rest:1' } }])]
      },
    },
    returnCase: { findUniqueOrThrow: async ({ where }: { where: { id: string } }) => { asked.push(where.id); throw new Error('cannot request') } },
  }
  const result = await finishCaseShopPayments(client as never)
  assert.deepEqual([asked, result.failed], [['case-120', 'case-249'], 2])
})
