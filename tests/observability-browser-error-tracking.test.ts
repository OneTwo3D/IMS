import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSync } from 'esbuild'

import {
  errorTrackingHtmlAttributes,
  readRuntimeBrowserErrorTracking,
  resolveBrowserErrorTracking,
} from '@/lib/observability/browser-error-tracking'

const DSN = 'https://k@errors.example.test/4'

test('runtime settings become data attributes on the document element', () => {
  const settings = readRuntimeBrowserErrorTracking({
    NEXT_PUBLIC_SENTRY_DSN: ` ${DSN} `,
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: 'production',
    NEXT_PUBLIC_SENTRY_RELEASE: '',
  })
  assert.deepEqual(errorTrackingHtmlAttributes(settings), {
    'data-error-tracking-dsn': DSN,
    'data-error-tracking-environment': 'production',
  })
})

test('nothing is published without a browser DSN, and a server DSN is never published', () => {
  const settings = readRuntimeBrowserErrorTracking({ SENTRY_DSN: DSN, NEXT_PUBLIC_SENTRY_ENVIRONMENT: 'production' })
  assert.deepEqual(errorTrackingHtmlAttributes(settings), {})
})

test('the browser prefers the runtime settings and falls back to the build-time ones', () => {
  const build = { dsn: 'https://k@built.example.test/1', environment: 'stage', release: 'r1' }
  assert.deepEqual(resolveBrowserErrorTracking({}, build), build)
  assert.deepEqual(
    resolveBrowserErrorTracking({ errorTrackingDsn: DSN, errorTrackingEnvironment: 'production' }, build),
    { dsn: DSN, environment: 'production', release: 'r1' },
  )
  assert.deepEqual(resolveBrowserErrorTracking({}, {}), { dsn: undefined, environment: undefined, release: undefined })
})

// The container image is built without a DSN, and `next build` replaces every `process.env.NEXT_PUBLIC_*`
// expression with the build-time value (an empty string there). The runtime reader must survive that.
test('the runtime reader still sees the container environment after build-time inlining', () => {
  const output = buildSync({
    entryPoints: ['lib/observability/browser-error-tracking.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    define: {
      'process.env.NEXT_PUBLIC_SENTRY_DSN': '""',
      'process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT': '""',
      'process.env.NEXT_PUBLIC_SENTRY_RELEASE': '""',
    },
  }).outputFiles[0].text
  const loaded = { exports: {} as typeof import('@/lib/observability/browser-error-tracking') }
  new Function('module', 'exports', 'process', output)(loaded, loaded.exports, { env: { NEXT_PUBLIC_SENTRY_DSN: DSN } })
  assert.equal(loaded.exports.readRuntimeBrowserErrorTracking().dsn, DSN)
  assert.equal(loaded.exports.readBuildTimeBrowserErrorTracking().dsn, undefined)
})
