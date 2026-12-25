/**
 * A FICTITIOUS SECOND ACCOUNTING CONNECTOR, on the model of ./fictitious-wms-connector.ts.
 *
 * WHY IT EXISTS. One accounting connector is registered, so several LIVE rules of the generic layer have no subject a test can
 * express with it: a daily-batch pass that debited ANOTHER ledger, a reversal read that cannot list a document's payments, a
 * posting routed to a second queue. Rows stamped with a connector this build does not register can also survive in a database.
 *
 * WHAT IT IS. A registry entry, a plugin id and, where a test asks for one, an enqueue route. It imports no Xero module and holds no
 * chart of accounts: whatever a test needs it to post, the test writes through the SHARED helpers production uses.
 *
 * HOW IT IS REGISTERED. {@link registerAcmeLedger} adds it to the live registry arrays for the life of the test PROCESS (one per
 * test file under `node --test`). Call it at the top of a file, BEFORE importing anything that derives a constant from the
 * registry at module load. Production cannot reach this: the arrays are `readonly` to the application, which never writes to
 * them, and nothing under app/ or lib/ imports tests/.
 */
import { ACCOUNTING_CONNECTORS, type AccountingConnectorDef, type AccountingConnectorId } from '../../lib/connectors/accounting-registry.ts'
import {
  INTEGRATION_PLUGIN_IDS,
  INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER,
  INTEGRATION_PLUGIN_SETTING_KEYS,
  integrationPluginSettingKey,
  type IntegrationPluginId,
} from '../../lib/integration-plugin-keys.ts'

export const ACME_LEDGER = 'acme-ledger'

/** The id as the registry's types know it. The one cast, so no test needs its own. */
export const ACME_LEDGER_ID = ACME_LEDGER as AccountingConnectorId

/** Register the fictitious connector AFTER the shipped one, so it never changes which wins when both are on. */
export function registerAcmeLedger(): void {
  const registry = ACCOUNTING_CONNECTORS as AccountingConnectorDef[]
  if (registry.some((entry) => entry.id === ACME_LEDGER_ID)) return
  registry.push({ id: ACME_LEDGER_ID, label: 'Acme Ledger', available: true })
  const pluginId = ACME_LEDGER as IntegrationPluginId
  ;(INTEGRATION_PLUGIN_IDS as IntegrationPluginId[]).push(pluginId)
  ;(INTEGRATION_PLUGIN_SETTING_KEYS as Record<string, string>)[ACME_LEDGER] = integrationPluginSettingKey(pluginId)
  const lockOrder = INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER as string[]
  lockOrder.push(integrationPluginSettingKey(pluginId))
  lockOrder.sort()
}

type EnqueueRoutes = typeof import('../../lib/accounting.ts').ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES

/**
 * Give the fictitious connector an enqueue route. The table is PASSED IN, because this file must not load lib/accounting before the
 * calling test has installed its module mocks.
 */
export function routeAcmeLedger(routes: EnqueueRoutes, route: NonNullable<EnqueueRoutes[string]>): void {
  ;(routes as Record<string, NonNullable<EnqueueRoutes[string]>>)[ACME_LEDGER] = route
}
