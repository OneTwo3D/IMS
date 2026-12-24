import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'

// The dashboard layout when the cart engine's switch cannot be read: no menu link, and the page still renders.

const shell = () => null
const pass = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children)
let read: () => Promise<boolean> = async () => true
mock.module('next/navigation', { namedExports: { redirect: () => { throw new Error('redirected') } } })
mock.module('@/lib/db', { namedExports: { db: { organisation: { findFirst: async () => null } } } })
mock.module('@/lib/auth/server', { namedExports: { requireAuth: async () => ({ user: { role: 'ADMIN' } }) } })
mock.module('@/lib/connectors/accounting-registry', { namedExports: { ACCOUNTING_CONNECTORS: [] } })
mock.module('@/components/layout/dashboard-shell', { namedExports: { DashboardShell: shell } })
mock.module('@/lib/integration-plugins', { namedExports: { getIntegrationPluginState: async () => ({}), isIntegrationModuleVisible: () => false } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({}) } })
mock.module('@/components/providers/base-currency-provider', { namedExports: { BaseCurrencyProvider: pass } })
mock.module('@/components/providers/timezone-provider', { namedExports: { TimeZoneProvider: pass } })
mock.module('@/components/export/personal-data-export-context', { namedExports: { PersonalDataExportProvider: pass } })
mock.module('@/lib/format-datetime', { namedExports: { DEFAULT_TIMEZONE: 'UTC' } })
mock.module('@/app/actions/needs-attention', { namedExports: { getNeedsAttentionView: async () => null } })
mock.module('@/lib/shell/status-summary', { namedExports: { getShellStatusSummary: async () => ({}) } })
mock.module('@/lib/domain/cart/settings', { namedExports: { isCartEngineEnabled: () => read() } })

const shellProps = (node: unknown): Record<string, unknown> | null => {
  if (!node || typeof node !== 'object') return null
  const element = node as { type?: unknown; props?: Record<string, unknown> }
  if (element.type === shell) return element.props!
  return shellProps(element.props?.children)
}

test('the layout reads a failing switch as off', async () => {
  const layout = (await import('@/app/(dashboard)/layout')).default as (props: { children: null }) => Promise<unknown>
  assert.equal(shellProps(await layout({ children: null }))!.cartEngineEnabled, true)
  read = async () => { throw new Error('setting read failed') }
  assert.equal(shellProps(await layout({ children: null }))!.cartEngineEnabled, false)
})
