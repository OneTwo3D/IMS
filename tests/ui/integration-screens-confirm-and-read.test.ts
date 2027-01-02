import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { listIntegrationPluginDescriptors } from '@/lib/domain/integrations/plugin-catalog'
import { INTEGRATION_PLUGIN_IDS, type IntegrationPluginState } from '@/lib/integration-plugin-keys'

/**
 * The integration screens' one-click actions, pinned against their source (dialogs cannot be opened
 * without a DOM here): each button calls its confirm function, never the action itself.
 */
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

const CONFIRMED: Array<[string, string[], string[]]> = [
  ['app/(dashboard)/sync/sync-client.tsx',
    ['confirmPushNow', 'handleGenerateClick', 'confirmReimport', 'confirmProductSync', 'confirmStockPush', 'confirmResetWcIdCache'],
    ['onClick={handlePushNow}', 'onClick={handleGenerate}', "onClick={() => handleSync('products')}", "onClick={() => handleSync('stock')}", 'onClick={handleResetWcIdCache}']],
  ['app/(dashboard)/sync/mintsoft-client.tsx',
    ['confirmProductVerify', 'confirmBundleVerify', 'handleSyncNowClick(binding)', "confirmReturnStatus(item, 'QUARANTINED')", "confirmReturnStatus(item, 'DISMISSED')"],
    ['onClick={handleRunProductVerify}', 'onClick={handleRunBundleVerify}', 'onClick={() => handleRunSyncNow(', "handleUpdateReturnStatus(item.id, 'DISMISSED')"]],
  ['app/(dashboard)/sync/mintsoft-suppliers/mintsoft-suppliers-client.tsx',
    ['confirmUnmap(row)', 'confirmCreate(row)'],
    ['onClick={() => run(() => unmapMintsoftSupplier', 'onClick={() => run(() => createMintsoftSupplierFromIms']],
  ['app/(dashboard)/sync/xero-client.tsx', ['confirmManualSync'], ['onClick={handleManualSync}']],
  ['app/(dashboard)/sync/payment-matching/payment-matching-client.tsx', ['choose(m.value)'], ['onClick={() => change(m.value)}']],
]

test('every confirmed button goes through its question and renders the dialog', () => {
  for (const [path, through, direct] of CONFIRMED) {
    const source = read(path)
    for (const name of through) assert.ok(source.includes(name), `${path}: ${name}`)
    for (const call of direct) assert.ok(!source.includes(call), `${path} still runs in one click: ${call}`)
    assert.ok(source.includes('{dialog}'), `${path} renders the dialog`)
  }
})

test('every plugin says what switching it off does', () => {
  const allOn = Object.fromEntries(INTEGRATION_PLUGIN_IDS.map((id) => [id, true])) as IntegrationPluginState
  const plugins = listIntegrationPluginDescriptors(allOn)
  assert.equal(plugins.length, INTEGRATION_PLUGIN_IDS.length)
  // More than one sentence: the one-line fallback for an unwritten connector does not count.
  for (const plugin of plugins) assert.ok(plugin.switchOffConsequences.length > 1, plugin.id)
})

test('connector cards are links with a visible name, and a sync log error can be opened', () => {
  const dashboard = read('app/(dashboard)/sync/sync-dashboard.tsx')
  assert.match(dashboard, /<Link href=\{`\/sync\?connector=\$\{connector\.id\}`\}/)
  assert.match(dashboard, /<h3[^>]*>\{connector\.name\}<\/h3>/)
  assert.ok(!/<Card[^>]*onClick/.test(dashboard))
  const client = read('app/(dashboard)/sync/sync-client.tsx')
  assert.match(client, /<SyncLogError message=\{l\.errorMessage\} \/>/)
})
