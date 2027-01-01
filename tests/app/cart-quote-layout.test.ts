import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'

// The dashboard layout reads the cart engine's switch in the same settings read as the integration plugins.

const shell = () => null
const pass = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children)
const reads: string[][] = []
let stored = new Map<string, string>()
mock.module('next/navigation', { namedExports: { redirect: () => { throw new Error('redirected') } } })
mock.module('@/lib/db', { namedExports: { db: { organisation: { findFirst: async () => null } } } })
mock.module('@/lib/auth/server', { namedExports: { requireAuth: async () => ({ user: { role: 'ADMIN' } }) } })
mock.module('@/lib/connectors/accounting-registry', { namedExports: { ACCOUNTING_CONNECTORS: [] } })
mock.module('@/components/layout/dashboard-shell', { namedExports: { DashboardShell: shell } })
mock.module('@/lib/settings-store', { namedExports: {
  getSettingValue: async () => { throw new Error('a read of its own') },
  getSettingValues: async (keys: string[]) => { reads.push(keys); return stored },
} })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({}) } })
mock.module('@/components/providers/base-currency-provider', { namedExports: { BaseCurrencyProvider: pass } })
mock.module('@/components/providers/timezone-provider', { namedExports: { TimeZoneProvider: pass } })
mock.module('@/components/export/personal-data-export-context', { namedExports: { PersonalDataExportProvider: pass } })
mock.module('@/lib/format-datetime', { namedExports: { DEFAULT_TIMEZONE: 'UTC' } })
mock.module('@/app/actions/needs-attention', { namedExports: { getNeedsAttentionView: async () => null } })
mock.module('@/lib/shell/status-summary', { namedExports: { getShellStatusSummary: async () => ({}) } })

const shellProps = (node: unknown): Record<string, unknown> | null => {
  if (!node || typeof node !== 'object') return null
  const element = node as { type?: unknown; props?: Record<string, unknown> }
  if (element.type === shell) return element.props!
  return shellProps(element.props?.children)
}

test('the layout reads the cart switch with the plugins, in one settings read', async () => {
  const layout = (await import('@/app/(dashboard)/layout')).default as (props: { children: null }) => Promise<unknown>
  const render = async () => shellProps(await layout({ children: null }))!
  stored = new Map([['cart_engine_enabled', 'true']])
  assert.equal((await render()).cartEngineEnabled, true)
  assert.equal(reads.length, 1)
  assert.ok(reads[0].includes('cart_engine_enabled') && reads[0].length > 1)
  assert.equal((await render()).shoppingIntegrationEnabled, false)
  stored = new Map()
  assert.equal((await render()).cartEngineEnabled, false)
})
