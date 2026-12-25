import { getSettingValues } from '@/lib/settings-store'
import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { WMS_CONNECTOR_IDS } from '@/lib/connectors/wms/types'
import {
  buildIntegrationPluginState,
  INTEGRATION_PLUGIN_SETTING_KEYS as PLUGIN_SETTING_KEYS,
  parseIntegrationPluginEnabled as parseEnabled,
  type IntegrationPluginId,
  type IntegrationPluginState,
} from '@/lib/integration-plugin-keys'

// The keys, the id union and the state shape now live in @/lib/integration-plugin-keys — a module
// with no imports, so the full-chain quiesce harness can name the same keys without pulling Prisma
// in (o3d-osl8 round 6, finding 2). Re-exported here because every existing call site imports them
// from this module and one canonical name per concept is the point of the split.
export type { IntegrationPluginId, IntegrationPluginState }

/**
 * Every registered plugin, off. Built over the id union rather than listed (o3d-m0ad): a listed
 * default silently omits a newly registered connector, and an omitted member reads as `undefined`,
 * which is not `false` — it is "this plugin does not exist".
 */
const DEFAULT_PLUGIN_STATE: IntegrationPluginState = buildIntegrationPluginState(() => false)

/** The plugin state and, from the same read, the values of further settings a caller needs beside it. */
export async function getIntegrationPluginStateWith(extraKeys: string[]): Promise<{ pluginState: IntegrationPluginState; values: Map<string, string> }> {
  const values = await getSettingValues([...Object.values(PLUGIN_SETTING_KEYS), ...extraKeys])
  return { pluginState: buildIntegrationPluginState((id) => parseEnabled(values.get(PLUGIN_SETTING_KEYS[id]))), values }
}

export async function getIntegrationPluginState(): Promise<IntegrationPluginState> {
  return (await getIntegrationPluginStateWith([])).pluginState
}

export async function isIntegrationPluginEnabled(id: IntegrationPluginId): Promise<boolean> {
  const state = await getIntegrationPluginState()
  return state[id]
}

export function isIntegrationModuleVisible(
  module: string,
  state: IntegrationPluginState = DEFAULT_PLUGIN_STATE,
): boolean {
  // Aggregate module groups span multiple connectors; the module is "visible"
  // when any backing connector is enabled. Kept data-driven so a new connector
  // (e.g. a 2nd WMS) is picked up by adding it to the registry list, with no
  // edit here.
  // DERIVED from the accounting registry, for the same reason the WMS arm below is derived from
  // WMS_CONNECTOR_IDS: a registered accounting connector nobody remembered here would otherwise
  // leave the Accounting module hidden while its own switch was on.
  if (module === 'accounting') return ACCOUNTING_CONNECTORS.some((connector) => state[connector.id])
  if (module === 'wms') return WMS_CONNECTOR_IDS.some((id) => state[id])

  // A per-connector module string (e.g. 'woocommerce', or any WMS connector id
  // such as 'mintsoft') maps to that plugin's own enabled flag.
  if (module in state) return state[module as IntegrationPluginId]

  return true
}

export const INTEGRATION_PLUGIN_SETTING_KEYS = PLUGIN_SETTING_KEYS
