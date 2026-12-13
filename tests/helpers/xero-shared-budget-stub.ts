import { mock } from 'node:test'
import * as real from '@/lib/connectors/xero/shared-call-budget'

/**
 * The Xero transport spends a slot of the SHARED (Postgres) day budget before every attempt (lib/connectors/xero/shared-call-budget.ts). Unit tests
 * that drive the real transport with a doubled `fetch` have no database, so they import this FIRST (before anything that loads api.ts) to answer
 * that one call. The budget itself is proved against a real database in tests/concurrency/xero-shared-call-budget.concurrent.test.ts and its
 * SQL contract in tests/connectors/xero-shared-call-budget.test.ts; nothing here stands in for those.
 */
export const sharedBudgetStub = {
  /** Set to refuse (or throw) the next reservations; null grants every one. */
  outcome: null as null | { ok: false; used: number; limit: number; waitMs: number } | Error,
  reserved: [] as string[],
  released: [] as string[],
}

mock.module('@/lib/connectors/xero/shared-call-budget', {
  namedExports: {
    ...real,
    reserveSharedXeroCall: async (tenantId: string) => {
      sharedBudgetStub.reserved.push(tenantId)
      const outcome = sharedBudgetStub.outcome
      if (outcome instanceof Error) throw outcome
      return outcome ?? { ok: true as const, used: 1, limit: 950 }
    },
    releaseSharedXeroCall: async (tenantId: string) => { sharedBudgetStub.released.push(tenantId) },
  },
})
