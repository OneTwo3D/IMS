import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { notFoundBackLink } from '../../lib/ui/not-found-back.ts'
import { csrfOriginCheckApplies } from '../../lib/security/csrf-origin.ts'

let pathname = '/inventory/gone'
mock.module('next/navigation', {
  namedExports: {
    usePathname: () => pathname,
    notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  },
})

test('the way back is the list of the section, when the role may open it', () => {
  assert.deepEqual(notFoundBackLink('/inventory/gone', 'ADMIN'), { href: '/inventory', label: 'Back to inventory' })
  assert.deepEqual(notFoundBackLink('/sales/contacts/gone', 'ADMIN'), { href: '/sales/contacts', label: 'Back to customers' })
  assert.deepEqual(notFoundBackLink('/inventory', 'ADMIN'), { href: '/dashboard', label: 'Back to dashboard' })
  assert.deepEqual(notFoundBackLink('/nothing-here', 'ADMIN'), { href: '/dashboard', label: 'Back to dashboard' })
  assert.deepEqual(notFoundBackLink('/inventory/gone', 'SUPPLIER'), { href: '/supplier/rfqs', label: 'Go to your RFQs' })
})

test('the view says the page was not found and links back', async () => {
  const { NotFoundView } = await import('../../components/error/not-found-view.tsx')
  const html = renderToStaticMarkup(createElement(NotFoundView, { role: 'ADMIN' }))
  assert.match(html, /Page not found/)
  assert.match(html, /href="\/inventory"[^>]*>Back to inventory/)
  pathname = '/nothing-here'
  assert.match(renderToStaticMarkup(createElement(NotFoundView, { role: 'ADMIN' })), /href="\/dashboard"/)
})

test('the catch-all page raises not-found', async () => {
  const { default: MissingPage } = await import('../../app/(dashboard)/[...missing]/page.tsx')
  assert.throws(() => MissingPage(), /NEXT_NOT_FOUND/)
})

test('an unknown API address answers 404 JSON, and does not exempt unlisted routes from the origin check', async () => {
  const route = await import('../../app/api/[...missing]/route.ts')
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const response = route[method]()
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { error: 'Not found' })
  }
  assert.equal(csrfOriginCheckApplies('POST', '/api/no-such-route'), true)
})
