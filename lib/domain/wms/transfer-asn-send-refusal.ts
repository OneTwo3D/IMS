import { resolveActiveWmsConnector } from '@/lib/connectors/wms/active-connector'
import { getWmsConnectorHooks } from '@/lib/connectors/wms/registry'

/**
 * Why the active warehouse connector would not send a transfer notice from this installation, or null when it would. With
 * `connectorId`, the active connector must also be that one. Everything that cannot be told is a refusal.
 */
export async function transferAsnSendRefusal(connectorId?: string): Promise<string | null> {
  const resolution = await resolveActiveWmsConnector()
  if (resolution.kind !== 'one' || (connectorId !== undefined && resolution.id !== connectorId)) {
    return 'There is no single active warehouse system to send the notice to.'
  }
  const asn = getWmsConnectorHooks(resolution.id).asn
  const actions = asn ? await asn() : null
  if (!actions?.transferAsnSendRefusal) return 'The warehouse system cannot send goods-in notices from the scanner.'
  return actions.transferAsnSendRefusal()
}
