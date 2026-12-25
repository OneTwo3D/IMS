import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

let userId = 'u1'
mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: userId, role: 'ADMIN' } }) } })
mock.module('@/lib/shell/global-search', { namedExports: { globalSearch: async () => [] } })

function req(q: string) {
  return { nextUrl: new URL(`http://x.test/api/shell/search?q=${q}`) } as never
}

test('the 121st search within a minute is a 429 with Retry-After and no-store, and the cap is per user', async () => {
  const { GET } = await import('../../app/api/shell/search/route.ts')
  for (let i = 0; i < 120; i++) assert.equal((await GET(req('abc'))).status, 200)
  const limited = await GET(req('abc'))
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1)
  assert.equal(limited.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await limited.json(), { groups: [], error: 'rate_limited' })
  userId = 'u2'
  assert.equal((await GET(req('abc'))).status, 200)
})
