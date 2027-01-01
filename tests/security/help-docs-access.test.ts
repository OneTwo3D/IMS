import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** The help documents are server actions, so any browser can call them: what comes back is decided here, not by the pages. */
let user: Record<string, unknown> | undefined
mock.module('@/lib/auth', { namedExports: { auth: async () => (user ? { user } : null) } })

const help = () => import('@/app/actions/help')

for (const [label, session] of [
  ['no session', undefined],
  ['a deactivated account', { id: 'u1', role: 'ADMIN', sessionInvalidReason: 'inactive-user' }],
  ['a second factor still pending', { id: 'u1', role: 'ADMIN', totpEnabled: true, totpVerified: false }],
  ['an unknown role', { id: 'u1', role: 'SOMETHING' }],
] as const) {
  test(`${label} reads no help document`, async () => {
    const { getHelpDoc, getHelpDocs } = await help()
    user = session
    assert.deepEqual(await getHelpDocs(), [])
    assert.equal(await getHelpDoc('getting-started'), null)
    assert.equal(await getHelpDoc('supplier-portal'), null)
  })
}

test('a supplier reads the supplier page only; an internal user reads the manual', async () => {
  const { getHelpDoc, getHelpDocs } = await help()
  user = { id: 'u1', role: 'SUPPLIER' }
  assert.deepEqual((await getHelpDocs()).map((d) => d.slug), ['supplier-portal'])
  assert.equal(await getHelpDoc('getting-started'), null)
  assert.equal((await getHelpDoc('supplier-portal'))?.slug, 'supplier-portal')
  user = { id: 'u1', role: 'READONLY' }
  assert.equal((await getHelpDoc('getting-started'))?.slug, 'getting-started')
  assert.ok((await getHelpDocs()).length > 10)
})
