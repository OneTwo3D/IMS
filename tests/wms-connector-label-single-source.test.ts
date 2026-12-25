/**
 * A WMS connector's display name is stated once (lib/connectors/wms/labels.ts) and read by BOTH the
 * registry (DTO-driven copy) and the /sync panel record (panel header and Integrations card). A second
 * literal in either place would give one warehouse two names on the screens that identify it.
 *
 * The one source is replaced with a name neither consumer could have written itself, so a literal left
 * in either of them fails here even while it happens to equal the real name.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'

const RENAMED = 'Renamed Warehouse'

mock.module('@/lib/connectors/wms/labels', { namedExports: { WMS_CONNECTOR_LABELS: { mintsoft: RENAMED } } })
// The panel's client component and its server actions: not rendered here.
mock.module('@/app/(dashboard)/sync/mintsoft-client', {
  namedExports: { MintsoftClient: function MintsoftClient() { return null } },
})

test('the registry, the /sync panel and the Integrations card all take the connector name from the one source', async () => {
  const registry = await import('../lib/connectors/wms/registry.ts')
  const panel = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  assert.equal(registry.findWmsConnectorLabel('mintsoft'), RENAMED, 'the registry label')
  assert.equal(panel.WMS_PANELS.mintsoft.label, RENAMED, 'the panel header label')
  assert.equal(panel.listWmsIntegrationCards(['mintsoft'])[0]?.name, RENAMED, 'the Integrations card title')
})
