import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import { destinationAfterLogin, mayRoleOpenPath, safeReturnPath, SECTION_PERMISSIONS } from '../../lib/auth/return-path.ts'
import { mountClientComponent } from '../fixtures/render-client-component.ts'

const pushed: string[] = []
let signedInRole = 'ADMIN'
mock.module('next/navigation', { namedExports: { useRouter: () => ({ push: (href: string) => pushed.push(href), refresh: () => undefined }) } })
mock.module('next-auth/react', {
  namedExports: {
    signIn: async () => ({}),
    getSession: async () => ({ user: { role: signedInRole } }),
    signOut: async () => undefined,
    useSession: () => ({ update: async () => ({ user: { role: signedInRole } }) }),
  },
})
mock.module('../../app/actions/passkey.ts', { namedExports: { getPasskeyAuthenticationOptions: async () => ({}), verifyPasskeyAuthentication: async () => ({}) } })

test('a same-origin relative path is followed, query included', () => {
  for (const path of [
    '/',
    '/purchase-orders?status=DRAFT',
    '/sales/abc123?tab=shipments#notes',
    '/inventory?search=a%2Fb%5Cc&page=2',
    '/inventory?next=//evil.example',
    '/help/getting%20started',
    '/loginhistory',
  ]) {
    assert.equal(safeReturnPath(path), path, path)
  }
})

test('anything that could leave the origin, or loop, is refused', () => {
  for (const path of [
    undefined, null, 7, ['/sales'], '', 'sales', './sales', '?a=1',
    '//evil.example', '//evil.example/sales', '///evil.example', '/\\evil.example', '\\\\evil.example', '/sales?a=\\',
    'https://evil.example', 'javascript:alert(1)', 'https:/evil.example', ' /sales', '/sales ', 'http://ims.example.com/sales',
    '/\tevil.example', '/\r\n/evil.example', '/sales\u0000', '/sales\u007f', '/caf\u00e9',
    '/%2Fevil.example', '/%2f%2fevil.example', '/%5Cevil.example', '/%5c%5cevil.example', '/%252Fevil.example', '/%25252Fevil.example',
    '/%09/evil.example', '/%0d%0a', '/%00', '/%E2%80%A8', '/%', '/%ff',
    '/sales/..//evil.example', '/sales/%2e%2e//evil.example', '/./%2Fevil.example', '/%252e%252e/x',
    '/%2525252Fevil.example',
    '/login', '/login?callbackUrl=%2Fsales', '/LOGIN', '/log%69n', '/api', '/api/export/x', '/%61pi/x', '/2fa', '/forgot-password', '/reset-password/x', '/_next/data',
    `/sales?q=${'a'.repeat(2100)}`,
  ]) {
    assert.equal(safeReturnPath(path), null, JSON.stringify(path))
  }
})

test('the destination falls back to the dashboard when the role may not see the page', () => {
  assert.equal(destinationAfterLogin('/purchase-orders?status=DRAFT', 'ADMIN'), '/purchase-orders?status=DRAFT')
  assert.equal(destinationAfterLogin('//evil.example', 'ADMIN'), '/dashboard')
  assert.equal(destinationAfterLogin(null, 'ADMIN'), '/dashboard')
  assert.equal(destinationAfterLogin('/sales', null), '/dashboard')
  // A supplier only goes back to its portal, help and profile; /dashboard then forwards it as before.
  assert.equal(destinationAfterLogin('/purchase-orders/abc', 'SUPPLIER'), '/dashboard')
  assert.equal(destinationAfterLogin('/supplier/rfqs/abc', 'SUPPLIER'), '/supplier/rfqs/abc')
  assert.equal(destinationAfterLogin('/profile', 'SUPPLIER'), '/profile')
  assert.equal(destinationAfterLogin('/no-such-page', 'SUPPLIER'), '/dashboard')
  assert.equal(destinationAfterLogin('/supplier/rfqs', 'ADMIN'), '/dashboard')
  assert.equal(destinationAfterLogin('/settings/company', 'WAREHOUSE'), '/dashboard')
  assert.equal(destinationAfterLogin('/stock-control/returns-in-transit', 'FINANCE'), '/stock-control/returns-in-transit')
  assert.equal(mayRoleOpenPath('/constructor', 'ADMIN'), true)
})

test('every section of the app has its permission listed', () => {
  const ungated = new Set(['help', 'profile', 'supplier', 'unknown-address'])
  const sections = readdirSync(new URL('../../app/(dashboard)', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('['))
    .map((entry) => entry.name)
  assert.deepEqual(sections.filter((name) => !ungated.has(name) && !(name in SECTION_PERMISSIONS)), [])
})

type Node = { type?: unknown; props?: { children?: unknown; onSubmit?: (event: { preventDefault: () => void }) => Promise<void>; onChange?: unknown } }

function findForm(node: unknown): Node | null {
  if (Array.isArray(node)) return node.map(findForm).find(Boolean) ?? null
  const element = node as Node | null
  if (!element || typeof element !== 'object' || !element.props) return null
  return element.type === 'form' ? element : findForm(element.props.children)
}

async function submit<P>(component: (props: P) => unknown, props: P): Promise<string | undefined> {
  pushed.length = 0
  const form = findForm(mountClientComponent(component, props).render().tree)
  assert.ok(form?.props?.onSubmit, 'no form rendered')
  await form.props.onSubmit({ preventDefault: () => undefined })
  return pushed[0]
}

test('the login form goes back to the requested page, and not for a role that may not see it', async () => {
  const { LoginForm } = await import('../../components/auth/login-form.tsx')
  signedInRole = 'ADMIN'
  assert.equal(await submit(LoginForm, { returnPath: '/purchase-orders?status=DRAFT' }), '/purchase-orders?status=DRAFT')
  assert.equal(await submit(LoginForm, {}), '/dashboard')
  signedInRole = 'SUPPLIER'
  assert.equal(await submit(LoginForm, { returnPath: '/purchase-orders/abc' }), '/dashboard')
})

test('the two-factor form does the same', async () => {
  const { TotpForm } = await import('../../components/auth/totp-form.tsx')
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => Response.json({ totpToken: 't' })) as typeof fetch
  try {
    signedInRole = 'ADMIN'
    assert.equal(await submit(TotpForm, { returnPath: '/sales?status=x' }), '/sales?status=x')
    signedInRole = 'SUPPLIER'
    assert.equal(await submit(TotpForm, { returnPath: '/sales?status=x' }), '/dashboard')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the proxy keeps the query on the way to /login and /2fa', async () => {
  const { handleProxy } = await import('../../proxy.ts')
  const request = () => new NextRequest('https://ims.example.com/purchase-orders?status=DRAFT&page=2')
  for (const [expected, session] of [
    ['/login', null],
    ['/2fa', { user: { totpEnabled: true, totpVerified: false } }],
  ] as const) {
    const response = await handleProxy(request(), async () => session)
    const location = new URL(response.headers.get('location') ?? '')
    assert.equal(location.pathname, expected)
    assert.equal(location.searchParams.get('callbackUrl'), '/purchase-orders?status=DRAFT&page=2')
  }
})
