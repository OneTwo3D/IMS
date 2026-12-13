import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { accountingSyncEnabledSettingKey, isStrandedRowUnclaimable } from '@/lib/domain/accounting/sync-row-claimability'
import type { db } from '@/lib/db'

/**
 * IS THIS ACCOUNTING CONNECTOR RETIRED - NOTHING CAN CLAIM ITS ROWS ANY MORE?
 *
 * The same two-part precondition the per-row settlement adopts a stranded row on (`isStrandedRowUnclaimable`): the connector is NOT the
 * active one AND its own sync toggle is off (or the connector is not in this build at all). Both halves matter: being off the active
 * connector only hides the row, while the manual Sync button of a registered connector runs on its toggle alone and would reclaim the
 * row and replay the operation over an operator's confirmation. Plain function, not a server action: it must not become an RPC endpoint.
 */
export async function isAccountingConnectorRetired(client: Pick<typeof db, 'setting'>, connector: string): Promise<boolean> {
  let activeConnector: string | null = null
  for (const candidate of ACCOUNTING_CONNECTORS) {
    if (await isIntegrationPluginEnabled(candidate.id)) { activeConnector = candidate.id; break }
  }
  const key = accountingSyncEnabledSettingKey(connector)
  const syncEnabledValue = key === null ? null : (await client.setting.findUnique({ where: { key }, select: { value: true } }))?.value ?? null
  return isStrandedRowUnclaimable({ connector, activeConnector, syncEnabledValue })
}
