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
  /** The bucket each reservation reported, and the bucket each release named (a release must name the one it was granted). */
  grantedSlots: [] as string[],
  releasedSlots: [] as Array<string | undefined>,
  /** When set, the reservation throws on the Nth call (1-based) and grants the others. */
  /** When set, reservations from the Nth call (1-based) on answer with this outcome. */
  refuseFromCall: null as null | { n: number; outcome: { ok: false; used: number; limit: number; waitMs: number } },
  throwOnCall: null as null | { n: number; error: Error },
  /** When set, a release does not finish until this promise settles (a slow database): the release is recorded first, then waits. */
  holdRelease: null as null | Promise<void>,
}

mock.module('@/lib/connectors/xero/shared-call-budget', {
  namedExports: {
    ...real,
    reserveSharedXeroCall: async (tenantId: string) => {
      sharedBudgetStub.reserved.push(tenantId)
      const outcome = sharedBudgetStub.outcome
      if (sharedBudgetStub.throwOnCall && sharedBudgetStub.reserved.length === sharedBudgetStub.throwOnCall.n) throw sharedBudgetStub.throwOnCall.error
      if (sharedBudgetStub.refuseFromCall && sharedBudgetStub.reserved.length >= sharedBudgetStub.refuseFromCall.n) return sharedBudgetStub.refuseFromCall.outcome
      if (outcome instanceof Error) throw outcome
      if (outcome) return outcome
      const bucketStart = `2026-12-13T10:00:00.${String(sharedBudgetStub.reserved.length).padStart(6, '0')}`
      sharedBudgetStub.grantedSlots.push(bucketStart)
      return { ok: true as const, used: 1, limit: 950, slot: { bucketStart } }
    },
    releaseSharedXeroCall: async (tenantId: string, slot?: { bucketStart: string }) => {
      sharedBudgetStub.released.push(tenantId)
      sharedBudgetStub.releasedSlots.push(slot?.bucketStart)
      if (sharedBudgetStub.holdRelease) await sharedBudgetStub.holdRelease
    },
  },
})
