import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match'

import { notFoundBackLink } from '../../lib/ui/not-found-back.ts'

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

test('unknown addresses are rewritten to a page that raises not-found, and /api addresses are left alone', async () => {
  const { default: config } = await import('../../next.config.ts')
  const rewrites = await config.rewrites?.()
  assert.ok(rewrites && !Array.isArray(rewrites))
  const [rule] = rewrites.fallback ?? []
  const matches = getPathMatch(rule.source)
  for (const path of ['/nope', '/inventory/gone/further', '/apix']) assert.ok(matches(path), path)
  for (const path of ['/api', '/api/nope', '/api/mobile/v1/nope']) assert.equal(matches(path), false, path)
  assert.equal(rule.destination, '/unknown-address')
  const { default: UnknownAddressPage } = await import('../../app/(dashboard)/unknown-address/page.tsx')
  assert.throws(() => UnknownAddressPage(), /NEXT_NOT_FOUND/)
})
