import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apiRouteAccessValues, apiRouteAuthPolicy } from '../../lib/security/route-auth-policy.ts'
import { apiRoutePathFromFile, discoverApiRouteFiles, discoverApiRoutePaths } from '../../scripts/list-api-routes.ts'

test('all API routes are present in the authorization policy map', async () => {
  const discoveredRoutes = await discoverApiRoutePaths()
  const policyRoutes = Object.keys(apiRouteAuthPolicy).sort()

  assert.deepEqual(policyRoutes, discoveredRoutes)
})

test('all policy entries use a known access classification and rationale', () => {
  const knownAccessValues = new Set<string>(apiRouteAccessValues)

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    assert.ok(knownAccessValues.has(policy.access), `${route} has unknown access ${policy.access}`)
    assert.ok(policy.reason.trim().length > 0, `${route} is missing an authorization rationale`)
  }
})

test('public and internal routes document why they can be reached without a normal user permission gate', () => {
  const publicLikeAccess = new Set(['public-webhook', 'xero-oauth', 'internal-dev-only'])

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    if (!publicLikeAccess.has(policy.access)) continue
    assert.match(
      policy.reason,
      /public|oauth|e2e|development|health|signed|auth\.js/i,
      `${route} needs an explicit public/internal access rationale`,
    )
  }
})

test('public-webhook policy entries are tracked for executable behavior coverage', () => {
  const routesWithBehaviorFixtures = new Set([
    '/api/auth/[...nextauth]',
    '/api/health',
    '/api/invoices/[id]',
    '/api/mobile/v1/pair',
    '/api/scanner-app/link',
    '/api/shop/v1/payments/dummy/notify',
    '/api/shopping/[connector]/credit-note-pdf',
    '/api/shopping/[connector]/invoice-pdf',
    '/api/uploads/branding/[filename]',
    '/api/webhooks/mintsoft/asn-booked-in',
    '/api/webhooks/shopping/[connector]/[resource]',
  ])

  const publicWebhookRoutes = Object.entries(apiRouteAuthPolicy)
    .filter((entry) => entry[1].access === 'public-webhook')
    .map(([route]) => route)
    .sort()

  assert.deepEqual(
    publicWebhookRoutes,
    [...routesWithBehaviorFixtures].sort(),
    'public-webhook routes need an executable behavior fixture or an explicit entry in this coverage contract',
  )
})

test('cron-secret routes call verifyCron before doing cron work', async () => {
  const files = await discoverApiRouteFiles()
  const fileByRoute = new Map(files.map((file) => [apiRoutePathFromFile(file), file]))

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    if (policy.access !== 'cron-secret') continue
    const file = fileByRoute.get(route)
    assert.ok(file, `${route} route file was not discovered`)
    const source = await readFile(file, 'utf8')
    assert.match(source, /verifyCron\s*\(/, `${route} must enforce verifyCron at runtime`)
  }
})

test('cron-secret routes apply the shared cron rate limiter after cron auth', async () => {
  const files = await discoverApiRouteFiles()
  const fileByRoute = new Map(files.map((file) => [apiRoutePathFromFile(file), file]))

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    if (policy.access !== 'cron-secret') continue
    const file = fileByRoute.get(route)
    assert.ok(file, `${route} route file was not discovered`)
    const source = await readFile(file, 'utf8')
    assert.match(source, /enforceCronRateLimit\s*\(/, `${route} must enforce cron rate limiting at runtime`)
    assert.ok(
      source.indexOf('verifyCron') < source.indexOf('enforceCronRateLimit'),
      `${route} must authenticate cron requests before consuming the rate-limit quota`,
    )
  }
})

test('admin-fresh routes call requireApiFreshAdmin before mutating high-risk state', async () => {
  const files = await discoverApiRouteFiles()
  const fileByRoute = new Map(files.map((file) => [apiRoutePathFromFile(file), file]))

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    if (policy.access !== 'admin-fresh') continue
    const file = fileByRoute.get(route)
    assert.ok(file, `${route} route file was not discovered`)
    const source = await readFile(file, 'utf8')
    assert.match(source, /requireApiFreshAdmin\b/, `${route} must enforce requireApiFreshAdmin at runtime`)
  }
})

test('mobile-device routes live under /api/mobile/v1 and use mobileRoute, and every route there is classified (pair is the one public exception)', async () => {
  const files = await discoverApiRouteFiles()
  const fileByRoute = new Map(files.map((file) => [apiRoutePathFromFile(file), file]))

  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    const underMobile = route.startsWith('/api/mobile/v1/')
    if (policy.access === 'mobile-device') {
      assert.ok(underMobile, `${route} has access mobile-device but is not under /api/mobile/v1/`)
      const file = fileByRoute.get(route)
      assert.ok(file, `${route} route file was not discovered`)
      const source = await readFile(file, 'utf8')
      assert.match(source, /mobileRoute\s*[<(]/, `${route} must be built with mobileRoute(`)
    } else if (underMobile) {
      assert.equal(route, '/api/mobile/v1/pair', `${route} is under /api/mobile/v1/ so it must be mobile-device`)
      assert.equal(policy.access, 'public-webhook')
      assert.match(policy.reason, /pairing code/i, 'pair must spell out why it is public')
    }
  }
})

test('shop-service routes and the routes under /api/shop/v1 are the same set, and each is built with shopRoute', async () => {
  const files = await discoverApiRouteFiles()
  const fileByRoute = new Map(files.map((file) => [apiRoutePathFromFile(file), file]))

  let checked = 0
  for (const [route, policy] of Object.entries(apiRouteAuthPolicy)) {
    // The one public route there: a payment provider has no service credential, and is trusted by its signature.
    if (route === '/api/shop/v1/payments/dummy/notify') {
      assert.equal(policy.access, 'public-webhook')
      assert.match(policy.reason, /signature/i, 'the notification must spell out what it trusts')
      continue
    }
    assert.equal(policy.access === 'shop-service', route.startsWith('/api/shop/v1/'), `${route}: access shop-service belongs to /api/shop/v1/ and nowhere else`)
    if (policy.access !== 'shop-service') continue
    const file = fileByRoute.get(route)
    assert.ok(file, `${route} route file was not discovered`)
    const source = await readFile(file, 'utf8')
    // Every exported method, not only the first: one bare export beside a wrapped one would be an open door.
    const exported = source.match(/^export .*$/gm) ?? []
    assert.ok(exported.length > 0, `${route} exports nothing`)
    for (const line of exported) assert.match(line, /^export const (GET|POST|PUT|PATCH|DELETE) = shopRoute\b/, `${route} must be built with shopRoute: ${line}`)
    checked += 1
  }
  assert.ok(checked >= 1)
})

test('route discovery follows Next.js route file and URL segment conventions', async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'ims-api-routes-'))
  const apiDir = path.join(fixtureRoot, 'app', 'api')

  try {
    const groupedRouteDir = path.join(apiDir, '(internal)', 'reports')
    const parallelRouteDir = path.join(apiDir, '@slot', 'health')
    const jsRouteDir = path.join(apiDir, 'webhooks', 'shop')
    await mkdir(groupedRouteDir, { recursive: true })
    await mkdir(parallelRouteDir, { recursive: true })
    await mkdir(jsRouteDir, { recursive: true })
    await writeFile(path.join(groupedRouteDir, 'route.tsx'), '')
    await writeFile(path.join(parallelRouteDir, 'route.mjs'), '')
    await writeFile(path.join(jsRouteDir, 'route.js'), '')

    assert.equal(
      apiRoutePathFromFile(path.join(groupedRouteDir, 'route.tsx'), apiDir),
      '/api/reports',
    )
    assert.deepEqual(await discoverApiRoutePaths(apiDir), [
      '/api/health',
      '/api/reports',
      '/api/webhooks/shop',
    ])
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
