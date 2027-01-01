import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCsp, cspHeaderName, errorTrackingOriginFromDsn, errorTrackingOriginsFromDsns, framesItself, generateNonce, getCspMode } from '@/lib/security/csp'

test('getCspMode enforces unless report-only or off is chosen explicitly', () => {
  assert.equal(getCspMode({}), 'enforce')
  assert.equal(getCspMode({ CSP_MODE: '' }), 'enforce')
  assert.equal(getCspMode({ CSP_MODE: 'nonsense' }), 'enforce')
  assert.equal(getCspMode({ CSP_MODE: 'enforce' }), 'enforce')
  assert.equal(getCspMode({ CSP_MODE: 'report-only' }), 'report-only')
  assert.equal(getCspMode({ CSP_MODE: ' Report-Only ' }), 'report-only')
  assert.equal(getCspMode({ CSP_MODE: 'off' }), 'off')
})

test('cspHeaderName maps enforce vs report-only', () => {
  assert.equal(cspHeaderName('enforce'), 'Content-Security-Policy')
  assert.equal(cspHeaderName('report-only'), 'Content-Security-Policy-Report-Only')
})

test('generateNonce returns distinct base64 nonces', () => {
  const a = generateNonce()
  const b = generateNonce()
  assert.notEqual(a, b)
  assert.match(a, /^[A-Za-z0-9+/]+={0,2}$/)
  // 16 bytes -> 24 base64 chars
  assert.equal(a.length, 24)
})

test('buildCsp pins script-src to the nonce with strict-dynamic', () => {
  const csp = buildCsp('abc123', false)
  assert.match(csp, /script-src [^;]*'nonce-abc123'/)
  assert.match(csp, /script-src [^;]*'strict-dynamic'/)
  assert.match(csp, /object-src 'none'/)
  assert.match(csp, /base-uri 'self'/)
  assert.match(csp, /frame-ancestors 'none'/)
  // production must not allow eval or ws
  assert.doesNotMatch(csp, /unsafe-eval/)
  assert.doesNotMatch(csp, /\bws:/)
})

test('buildCsp allows eval and websockets only in development', () => {
  const dev = buildCsp('n', true)
  assert.match(dev, /script-src [^;]*'unsafe-eval'/)
  assert.match(dev, /connect-src [^;]*ws:/)
})

test('buildCsp allows any HTTPS image so external product/logo/avatar URLs render under enforce (4jl5)', () => {
  const csp = buildCsp('n', false)
  assert.match(csp, /img-src 'self' data: blob: https:/)
  // still excludes plain http (upgrade-insecure-requests handles legacy urls)
  assert.doesNotMatch(csp, /img-src [^;]*\bhttp:/)
})

test('buildCsp gates Turnstile origin behind the enabled flag (frame-src + connect-src)', () => {
  const off = buildCsp('n', false)
  // Default: no framing, Turnstile origin absent
  assert.match(off, /frame-src 'none'/)
  assert.doesNotMatch(off, /challenges\.cloudflare\.com/)

  const on = buildCsp('n', false, { turnstileEnabled: true })
  assert.match(on, /frame-src [^;]*https:\/\/challenges\.cloudflare\.com/)
  assert.match(on, /connect-src [^;]*https:\/\/challenges\.cloudflare\.com/)
  // still nonce-based scripts (strict-dynamic), no external script host
  assert.match(on, /script-src [^;]*'strict-dynamic'/)
  assert.doesNotMatch(on, /script-src [^;]*challenges\.cloudflare\.com/)
})

test('only the product editor page may frame a page of the IMS, and only the IMS itself', () => {
  assert.equal(framesItself('/inventory/abc123/editor'), true)
  assert.equal(framesItself('/inventory/abc123/editor/'), true)
  for (const path of ['/inventory', '/inventory/abc123', '/inventory/abc123/editor/more', '/inventory/abc123/editors', '/sales/abc123/editor', '/inventory/a/b/editor', '/login']) {
    assert.equal(framesItself(path), false, path)
  }
  assert.match(buildCsp('n', false, { frameSelf: true }), /(^|; )frame-src 'self'(;|$)/)
  assert.match(buildCsp('n', false, { frameSelf: true, turnstileEnabled: true }), /frame-src 'self' https:\/\/challenges\.cloudflare\.com(;|$)/)
  // Nothing may frame the page itself, the editor included.
  assert.match(buildCsp('n', false, { frameSelf: true }), /frame-ancestors 'none'/)
})

test('errorTrackingOriginFromDsn derives an https origin only', () => {
  assert.equal(errorTrackingOriginFromDsn('https://pubkey@errors.example.test/4'), 'https://errors.example.test')
  assert.equal(errorTrackingOriginFromDsn('https://pubkey@errors.example.test:8443/4'), 'https://errors.example.test:8443')
  assert.equal(errorTrackingOriginFromDsn(undefined), null)
  assert.equal(errorTrackingOriginFromDsn('  '), null)
  assert.equal(errorTrackingOriginFromDsn('http://pubkey@errors.example.test/4'), null)
  assert.equal(errorTrackingOriginFromDsn('not a url'), null)
})

test('buildCsp adds the error-tracking origin to connect-src only when provided', () => {
  const baseline = buildCsp('n', false)
  // Unset (or invalid DSN -> null): the policy is byte-for-byte unchanged
  assert.equal(buildCsp('n', false, { errorTrackingOrigins: errorTrackingOriginsFromDsns([undefined]) }), baseline)
  assert.equal(buildCsp('n', false, { errorTrackingOrigins: errorTrackingOriginsFromDsns(['http://k@h.test/1']) }), baseline)

  const on = buildCsp('n', false, { errorTrackingOrigins: errorTrackingOriginsFromDsns(['https://k@errors.example.test/4']) })
  assert.match(on, /connect-src [^;]*https:\/\/errors\.example\.test(;|\s|$)/)
  // only connect-src gains it
  assert.doesNotMatch(on, /script-src [^;]*errors\.example\.test/)
  assert.doesNotMatch(on, /frame-src [^;]*errors\.example\.test/)
})

test('errorTrackingOriginsFromDsns keeps each distinct https origin once', () => {
  assert.deepEqual(
    errorTrackingOriginsFromDsns([
      'https://a@errors.example.test/4',
      undefined,
      'https://b@errors.example.test/5',
      'https://c@other.example.test/1',
      'http://d@plain.example.test/1',
    ]),
    ['https://errors.example.test', 'https://other.example.test'],
  )
})
