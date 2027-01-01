import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  NAVIGATION_TIMEOUT_MS,
  finishNavigation,
  pendingNavigation,
  startNavigation,
  subscribeNavigation,
} from '@/lib/ui/navigation-progress'

let linkPending = false
mock.module('next/link', {
  namedExports: { useLinkStatus: () => ({ pending: linkPending }) },
})

const HERE = 'http://ims.test/sales?page=2'

test('a navigation to another page or another filter is pending until it is finished', () => {
  let calls = 0
  const stop = subscribeNavigation(() => calls++)
  startNavigation('/analytics/cogs', HERE)
  const first = pendingNavigation()
  assert.notEqual(first, 0)
  startNavigation('/sales?page=3', HERE)
  assert.notEqual(pendingNavigation(), first, 'a second click is its own navigation')
  finishNavigation()
  assert.equal(pendingNavigation(), 0)
  assert.equal(calls, 3)
  stop()
})

test('the page already shown, or an anchor on it, never starts the bar', () => {
  for (const url of [HERE, '/sales?page=2', '/sales?page=2#rows', `${HERE}#top`]) {
    startNavigation(url, HERE)
    assert.equal(pendingNavigation(), 0, url)
  }
})

test('a navigation that never changes the address is given up on', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  startNavigation('/analytics', HERE)
  t.mock.timers.tick(NAVIGATION_TIMEOUT_MS - 1)
  assert.notEqual(pendingNavigation(), 0)
  t.mock.timers.tick(1)
  assert.equal(pendingNavigation(), 0)
})

test('the router start hook feeds both error tracking and the progress bar', () => {
  const source = readFileSync('instrumentation-client.ts', 'utf8')
  assert.match(source, /export function onRouterTransitionStart[\s\S]*captureRouterTransitionStart\(url, navigationType\)[\s\S]*startNavigation\(url, window\.location\.href\)/)
})

test('the menu entry mark is visible only while its link is pending, keeps its place, and honours reduced motion', async () => {
  const { NavPending } = await import('@/components/layout/nav-pending')
  const idle = renderToStaticMarkup(React.createElement(NavPending))
  assert.match(idle, /opacity-0/)
  assert.match(idle, /aria-hidden="true"/)
  assert.doesNotMatch(idle, /data-pending|animate-spin/)
  linkPending = true
  const busy = renderToStaticMarkup(React.createElement(NavPending))
  assert.match(busy, /data-pending/)
  assert.match(busy, /animate-spin/)
  assert.match(busy, /motion-reduce:animate-none/)
  linkPending = false
})

test('the skeletons say what is loading to a screen reader and hide their boxes from it', async () => {
  const { ListSkeleton, ReportSkeleton } = await import('@/components/loading/page-skeletons')
  for (const [Component, text] of [[ListSkeleton, 'Loading list'], [ReportSkeleton, 'Loading report']] as const) {
    const html = renderToStaticMarkup(React.createElement(Component))
    assert.ok(html.includes(text))
    assert.match(html, /<div aria-hidden="true"/)
  }
})

// ---------------------------------------------------------------------------
// Where the skeleton boundaries sit: the HTTP status must stay what it was
// ---------------------------------------------------------------------------

const DASHBOARD = 'app/(dashboard)'
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))

test('there is no loading.tsx: one would start the response before a page can answer 404 or redirect', () => {
  assert.deepEqual(walk('app').filter((f) => /\/loading\.(t|j)sx?$/.test(f)), [])
})

const reportDirs = readdirSync(`${DASHBOARD}/analytics`).filter((n) => existsSync(`${DASHBOARD}/analytics/${n}/layout.tsx`))

test('every heavy analytics report has a skeleton boundary', () => {
  const without = readdirSync(`${DASHBOARD}/analytics`)
    .filter((n) => existsSync(`${DASHBOARD}/analytics/${n}/page.tsx`) && !reportDirs.includes(n))
  // forecast only redirects; reorder holds a product page below it and draws its boundary inside its own page.
  assert.deepEqual(without.sort(), ['forecast', 'reorder'])
})

test('each report boundary runs the same gate as its page, before it, and wraps no child page', () => {
  assert.ok(reportDirs.length > 30)
  for (const name of reportDirs) {
    const dir = `${DASHBOARD}/analytics/${name}`
    const pageGate = /await (require\w+\([^)]*\))/.exec(readFileSync(`${dir}/page.tsx`, 'utf8'))?.[1]
    const layoutGate = /reportLoadingLayout\((?:\(\) => (require\w+\([^)]*\))|(require\w+))\)/.exec(readFileSync(`${dir}/layout.tsx`, 'utf8'))
    assert.ok(pageGate && layoutGate, name)
    assert.equal(layoutGate[1] ?? `${layoutGate[2]}()`, pageGate, name)
    assert.deepEqual(walk(dir).filter((f) => f.endsWith('/page.tsx')), [`${dir}/page.tsx`], name)
  }
})

test('the report layout refuses before it renders any boundary', async () => {
  const { reportLoadingLayout } = await import('@/components/loading/report-loading-layout')
  const refusal = new Error('redirected')
  const refused = reportLoadingLayout(async () => { throw refusal })
  await assert.rejects(refused({ children: 'report' }), refusal)
  const allowed = await reportLoadingLayout(async () => undefined)({ children: 'report' })
  assert.equal(allowed.type, React.Suspense)
  assert.equal(allowed.props.children, 'report')
})

for (const file of ['sales/page.tsx', 'purchase-orders/page.tsx', 'inventory/page.tsx', 'analytics/reorder/page.tsx']) {
  test(`${file}: the access gate is awaited before the skeleton boundary`, () => {
    const source = readFileSync(`${DASHBOARD}/${file}`, 'utf8')
    const page = source.slice(source.indexOf('export default async function'))
    const gate = page.search(/await require\w+\([^)]*\)/)
    assert.ok(gate > 0 && gate < page.indexOf('<Suspense'))
  })
}
