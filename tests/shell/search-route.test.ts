import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

let user = { id: 'u1', role: 'ADMIN' }
let failure: Error | null = null
const searched: string[] = []
mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user }) } })
mock.module('@/lib/shell/global-search', {
  namedExports: {
    globalSearch: async (_role: string, q: string) => {
      searched.push(q)
      if (failure) throw failure
      return []
    },
  },
})

const load = () => import('../../app/api/shell/search/route.ts')
const req = (body: string) => new Request('http://x.test/api/shell/search', { method: 'POST', body }) as never
const ask = (q: string) => req(JSON.stringify({ q }))

test('the search is a POST only: what is typed never sits in a URL', async () => {
  const route = await load()
  assert.equal('GET' in route, false)
  const answer = await route.POST(ask('abc'))
  assert.equal(answer.status, 200)
  assert.equal(answer.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(searched, ['abc'])
})

test('a supplier account is refused before anything is searched', async () => {
  const { POST } = await load()
  searched.length = 0
  user = { id: 's1', role: 'SUPPLIER' }
  const answer = await POST(ask('abc'))
  assert.equal(answer.status, 403)
  assert.deepEqual(searched, [])
  user = { id: 'u1', role: 'ADMIN' }
})

test('a body that is not { q: string }, or is too large, is refused without being searched', async () => {
  const { POST } = await load()
  searched.length = 0
  for (const body of ['nope', '{"q":5}', 'null', '{}']) assert.equal((await POST(req(body))).status, 400, body)
  assert.equal((await POST(ask('x'.repeat(5000)))).status, 413)
  assert.deepEqual(searched, [])
})

test('a failing search logs neither the query nor the error message', async (t) => {
  const { POST } = await load()
  const logged: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args) })
  failure = new Error('Invalid invocation: contains: "Mrs Private"')
  const answer = await POST(ask('Mrs Private'))
  failure = null
  assert.equal(answer.status, 500)
  assert.doesNotMatch(JSON.stringify([logged, await answer.json()]), /Private/)
  assert.equal(logged.length, 1)
})

test('the 121st search within a minute is a 429 with Retry-After and no-store, and the cap is per user', async () => {
  const { POST } = await load()
  user = { id: 'cap1', role: 'ADMIN' }
  for (let i = 0; i < 120; i++) assert.equal((await POST(ask('abc'))).status, 200)
  const limited = await POST(ask('abc'))
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1)
  assert.equal(limited.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await limited.json(), { groups: [], error: 'rate_limited' })
  user = { id: 'cap2', role: 'ADMIN' }
  assert.equal((await POST(ask('abc'))).status, 200)
})
