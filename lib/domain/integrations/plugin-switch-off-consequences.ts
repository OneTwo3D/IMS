/**
 * What switching an integration plugin OFF does, as the Plugins screen states it before saving.
 * Every sentence describes server behaviour; change it together with that behaviour.
 * Imports nothing at run time, because a client component reads it.
 */
import type { IntegrationPluginId } from '@/lib/integration-plugin-keys'

const CONSEQUENCES: Partial<Record<IntegrationPluginId, readonly string[]>> = {
  woocommerce: [
    'IMS stops importing orders and products from the store and stops pushing stock to it. The WooCommerce scheduled jobs are removed.',
    'Webhooks the store sends meanwhile are accepted and saved. They are processed after you switch it on again.',
    'Store updates for orders shipped, cancelled or put on hold meanwhile stay queued and are sent after you switch it on again. Product detail changes and part shipments are not queued.',
    'Connection details and settings are kept. When you switch it on again, order import carries on from where it stopped and the next daily stock pass updates the store, if stock push is on.',
  ],
  xero: [
    'IMS stops sending to Xero and reading from it. The accounting scheduled jobs are removed and the accounting screens are hidden.',
    'Entries already queued are kept and listed on Integrations as waiting for an inactive connector. Do not cancel them there if you will switch Xero on again.',
    'Invoices, bills, credit notes and payments recorded in IMS meanwhile are not queued, and switching Xero on again does not send them all afterwards. Check that period in Xero.',
    'The connection and account mapping are kept. When you switch it on again, queued entries are sent on the next sync, and the daily journals can include stock and sales from the time it was off.',
  ],
  mintsoft: [
    'IMS stops sending orders and incoming deliveries to Mintsoft and stops reading despatches, stock and returns from it. The Mintsoft scheduled jobs are removed.',
    'Booked-in messages Mintsoft sends meanwhile are refused and IMS does not keep them. Check open incoming deliveries after you switch it on again.',
    'The connection and warehouse links are kept. When you switch it on again, the scheduled jobs resume and orders still waiting to be sent are sent.',
  ],
}

/** For a connector nobody has written sentences for yet. */
const GENERIC_CONSEQUENCES: readonly string[] = [
  'Its sync screens and scheduled jobs stop. Connection details and settings are kept.',
]

export function pluginSwitchOffConsequences(id: IntegrationPluginId): readonly string[] {
  return CONSEQUENCES[id] ?? GENERIC_CONSEQUENCES
}
