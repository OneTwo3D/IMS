import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { errorReference, retryRouteError } from '../../lib/ui/route-error.ts'

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => undefined, replace: () => undefined }) } })

test('errorReference accepts a plain digest and rejects anything else', () => {
  assert.equal(errorReference({ digest: ' 1234567890 ' }), '1234567890')
  assert.equal(errorReference({}), null)
  assert.equal(errorReference({ digest: '<script>' }), null)
  assert.equal(errorReference({ digest: 42 }), null)
})

test('retry refreshes the server tree and clears the boundary, in that order', () => {
  const calls: string[] = []
  retryRouteError({ refresh: () => calls.push('refresh'), reset: () => calls.push('reset') })
  assert.deepEqual(calls, ['refresh', 'reset'])
})

test('the view shows the digest, never the raw message, and offers no login action', async () => {
  const { RouteErrorView } = await import('../../components/error/route-error-view.tsx')
  const error = Object.assign(new Error('Xero token expired: secret detail'), { digest: 'abc123' })
  const html = renderToStaticMarkup(createElement(RouteErrorView, { error, reset: () => undefined }))
  assert.match(html, /Reference: <code[^>]*>abc123<\/code>/)
  assert.match(html, /Try again/)
  assert.match(html, /href="\/dashboard"/)
  assert.doesNotMatch(html, /secret detail|Xero token/)
  assert.doesNotMatch(html, /login/i)
})

test('the view omits the reference when there is no digest', async () => {
  const { RouteErrorView } = await import('../../components/error/route-error-view.tsx')
  const html = renderToStaticMarkup(createElement(RouteErrorView, { error: new Error('x'), reset: () => undefined, backHref: '/sales', backLabel: 'Back to sales orders' }))
  assert.doesNotMatch(html, /Reference:/)
  assert.match(html, /href="\/sales"[^>]*>Back to sales orders/)
})
