import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { getPublicAppUrl } from '@/lib/public-app-url'
import { outboundWriteRefusal } from '@/lib/security/outbound-write-grant'
import { getMintsoftApiConfiguration } from './api/auth'
import { mintsoftAsnCreateShadowNotice } from './producer-seam'

/**
 * Why `createMintsoftTransferAsn` could not send a notice from this installation just now, or null. It asks the same questions the
 * create and its transport ask (plugin switch, producer hold, outbound write grant, callback configuration) and reads only, so a
 * caller can refuse to dispatch goods whose notice would certainly be held.
 */
export async function mintsoftTransferAsnSendRefusal(): Promise<string | null> {
  if (!await isIntegrationPluginEnabled('mintsoft')) return 'Mintsoft is disabled.'
  const shadow = mintsoftAsnCreateShadowNotice()
  if (shadow) return shadow
  const config = await getMintsoftApiConfiguration()
  if (!config.baseUrl) return 'The Mintsoft connection is not configured.'
  const held = outboundWriteRefusal({
    connectorName: 'Mintsoft',
    method: 'PUT',
    url: new URL('api/ASN', config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`),
    writeScopeId: config.clientId ?? '',
  })
  if (held) return 'This installation is not allowed to write to Mintsoft.'
  if (!await getPublicAppUrl()) return 'Set the public app URL before Mintsoft ASNs can be created.'
  if (!config.webhookSecret) return 'Save a Mintsoft webhook secret before Mintsoft ASNs can be created.'
  return null
}
