import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { MintsoftDashboardData } from '@/app/actions/mintsoft-sync'
import { formatDateTime } from '@/lib/format-datetime'

/** The Xero panel names only tabs it has, and the Mintsoft panel shows times in the organisation's zone. */

test('every tab the Xero panel sends a reader to is one of its tabs', () => {
  const source = readFileSync('app/(dashboard)/sync/xero-client.tsx', 'utf8')
  const declared = source.slice(source.indexOf('const XERO_TABS = ['), source.indexOf('] as const'))
  const tabs = [...declared.matchAll(/label: '([^']+)'/g)].map((m) => m[1])
  assert.ok(tabs.includes('Accounts') && tabs.includes('Sync'), 'PRECONDITION: the tab list was read')
  // "the Tax tab", "the Accounts and Tax tabs", "the A, B and C tabs".
  const named = [...source.matchAll(/\bthe ((?:[A-Z][A-Za-z]*(?: Batch)?(?:, | and )?)+) tabs?\b/g)]
    .flatMap((m) => m[1].split(/, | and /))
  assert.ok(named.length >= 3, 'PRECONDITION: the sentences were found')
  for (const name of named) assert.ok(tabs.includes(name), `"${name}" is not a tab`)
})

const ACTIONS = [
  'confirmMintsoftAlignmentMode', 'deleteMintsoftBinding', 'ignoreMintsoftSkuRenameHoldAction', 'resetMintsoftContentRefusalAction',
  'listMintsoftKeptBundleClaims', 'resolveMintsoftKeptBundleClaim', 'restockMintsoftReturnInboxItem', 'runMintsoftBundleVerifyNow',
  'runMintsoftProductVerifyNow', 'runMintsoftReturnsSyncNow', 'runMintsoftStockSyncNow', 'saveMintsoftBinding',
  'saveMintsoftConnectionSettings', 'testMintsoftConnection', 'updateMintsoftReturnInboxStatus',
]
mock.module('@/app/actions/mintsoft-sync', { namedExports: Object.fromEntries(ACTIONS.map((name) => [name, async () => ({ success: true })])) })
mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => undefined, push: () => undefined }) } })
mock.module('@/components/auth/use-step-up-reauth', {
  namedExports: { useStepUpReauth: () => ({ promptReauth: async () => false, stepUpDialog: null }), isFreshAuthFailure: () => false },
})
mock.module('@/app/(dashboard)/sync/mintsoft-courier-map', {
  namedExports: { MintsoftCourierMapSection: () => null, MintsoftOrderDispatchSection: () => null, MintsoftSendIossNumberSection: () => null },
})
mock.module('@/app/(dashboard)/sync/merge-candidates-section', { namedExports: { MergeCandidatesSection: () => null } })

const STOCK_SYNC = '2026-07-01T09:15:00.000Z'
const JOB = '2026-07-02T10:20:00.000Z'
const DISCREPANCY = '2026-07-03T11:25:00.000Z'
const RECEIVED = '2026-07-04T12:30:00.000Z'

test('the Mintsoft panel prints no raw timestamps', async () => {
  const { MintsoftClient } = await import('@/app/(dashboard)/sync/mintsoft-client')
  const { TimeZoneProvider } = await import('@/components/providers/timezone-provider')
  const data = {
    connection: { envOverrides: {}, connectionTest: { status: 'never' }, label: 'M', baseUrl: '', username: '' },
    status: { bindingCount: 1 },
    bindings: [{ id: 'b1', warehouseId: 'w1', active: true, stockSyncMode: 'DISABLED', lastStockSyncAt: STOCK_SYNC, thresholds: null, reportRecipients: [], returnsMode: 'DISABLED', bundleSyncDirection: 'DISABLED' }],
    warehouses: [], externalWarehouses: [], warehouseLookupError: null,
    recentStockSyncJobs: [{ id: 'j1', type: 'STOCK', status: 'SUCCESS', startedAt: JOB, finishedAt: null }],
    openDiscrepancies: [{ id: 'd1', lastSeenAt: DISCREPANCY }], openDiscrepancyCount: 1,
    bundleLinks: [], keptBundleClaims: { total: 0, query: '', claims: [] },
    returnsInbox: [{ id: 'r1', status: 'PENDING', receivedAt: RECEIVED, updatedAt: RECEIVED }],
    receiptReviewEvents: [], receiptReviewEventCount: 0,
    availableOrderLookupConnectors: [], orderLookupConnectorRequired: false, adjustmentReasons: [],
    returnConditionCheckEnabled: false, writeOffRouteByWarehouseCode: {}, returnsOnlyWarehouseCodes: [],
  } as unknown as MintsoftDashboardData

  const zoned = { value: 'Asia/Tokyo', children: createElement(MintsoftClient, { data, configured: true }) }
  const html = renderToStaticMarkup(createElement(TimeZoneProvider, zoned))
  for (const iso of [STOCK_SYNC, JOB, DISCREPANCY, RECEIVED]) {
    assert.ok(!html.includes(iso), `raw ${iso} is shown`)
    assert.ok(html.includes(formatDateTime(iso, undefined, 'Asia/Tokyo')), `${iso} in the organisation zone`)
  }
})
