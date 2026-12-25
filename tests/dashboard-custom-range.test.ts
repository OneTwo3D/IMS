import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The dashboard's custom range comes straight from the caller: getDashboardData is a
 * `'use server'` export, and the chart builds one bucket per month of the range. So the
 * server has to refuse a bad or over-long range before it reads anything.
 */

let reads = 0

class ReachedDatabase extends Error {
  constructor() { super('REACHED_DATABASE') }
}

const recordingDb: unknown = new Proxy({}, {
  get(_target, model: string) {
    if (model === 'then') return undefined
    if (model.startsWith('$')) return async () => { reads++; throw new ReachedDatabase() }
    return new Proxy({}, { get: () => async () => { reads++; throw new ReachedDatabase() } })
  },
})

mock.module('@/lib/db', { namedExports: { db: recordingDb } })
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) },
})

async function load(from?: string, to?: string) {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  reads = 0
  return getDashboardData('custom', 'previous_period', from, to)
}

const REFUSED: Array<[string, string | undefined, string | undefined, RegExp]> = [
  ['text that is not a date', 'yesterday', '2026-01-31', /valid start and end date/],
  ['a date that does not exist', '2026-02-30', '2026-03-31', /valid start and end date/],
  ['a six-digit year', '2026-01-01', '+275760-01-01', /valid start and end date/],
  ['a year before 1900', '0001-01-01', '0001-12-31', /valid start and end date/],
  ['a start after the end', '2026-03-01', '2026-02-01', /on or before the end date/],
  ['a span over five years', '2021-01-01', '2026-01-02', /no longer than 5 years/],
  ['a span of thousands of years', '1900-01-01', '9999-12-31', /no longer than 5 years/],
  ['an old start with the end left out', '1990-01-01', undefined, /no longer than 5 years/],
  ['a future start with the end left out', '2999-01-01', undefined, /on or before the end date/],
]

for (const [label, from, to, message] of REFUSED) {
  test(`getDashboardData refuses ${label}, having read nothing`, async () => {
    await assert.rejects(() => load(from, to), message)
    assert.equal(reads, 0)
  })
}

const ACCEPTED: Array<[string, string | undefined, string | undefined]> = [
  ['one day', '2026-03-01', '2026-03-01'],
  ['exactly five years', '2021-01-01', '2026-01-01'],
  ['a leap day start', '2024-02-29', '2024-03-31'],
  ['no dates at all', undefined, undefined],
  ['empty strings', '', ''],
]

for (const [label, from, to] of ACCEPTED) {
  test(`getDashboardData accepts ${label} and goes on to read`, async () => {
    await assert.rejects(() => load(from, to), ReachedDatabase)
    assert.ok(reads > 0)
  })
}
