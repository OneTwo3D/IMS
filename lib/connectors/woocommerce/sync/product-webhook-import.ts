import { wcFetch } from '@/lib/connectors/woocommerce/api'
import { snapshotProductSyncContext, syncWcProductToIms } from '@/lib/connectors/woocommerce/sync/product-sync'
import type { WcFullProduct } from '@/lib/connectors/woocommerce/sync/types'

/**
 * The product webhook is a SIGNAL that a product changed, not the data to import.
 *
 * WooCommerce builds a `product.updated` body inside the request that saved the product, which can be a shopper's: a
 * multi-currency plugin then writes `regular_price`, `sale_price` and `price` in that visitor's currency, and IMS would store
 * them as base-currency prices. The same body names a variation by WooCommerce's own title instead of the name the product
 * pull builds. So nothing is imported from the body: the product (for a variation, its parent with every variation) is read
 * over REST and imported exactly as the pull imports it. Only `id`, `type` and `parent_id` of the body are used.
 *
 * Reading the current state also makes delivery order irrelevant: a late or replayed delivery cannot write old values.
 */

/** How long one read may stand in for other deliveries received before it started. */
export const WC_WEBHOOK_READ_REUSE_MS = 10 * 60_000
const MAX_REMEMBERED_READS = 500

/** Successful imports by WooCommerce product id. Per process: a second server only reads once more. */
const recentReads = new Map<number, { startedAt: number; syncVersion: string }>()

type ImportResult = Awaited<ReturnType<typeof syncWcProductToIms>> & {
  /** WooCommerce answers 404: there is nothing to import. */
  gone?: boolean
}

export async function importWcProductForWebhook(
  delivered: { id: number; type?: unknown; parent_id?: unknown },
  /** When IMS received the delivery. A product read started after that already shows the change it announces. */
  receivedAt?: Date,
): Promise<ImportResult> {
  try {
    // Credentials and settings version together, BEFORE the read: the import refuses the answer if the version moves.
    const { creds, syncVersion } = await snapshotProductSyncContext()

    const alreadyRead = (id: number) => {
      const last = recentReads.get(id)
      return Boolean(
        receivedAt && last && last.syncVersion === syncVersion
        && last.startedAt > receivedAt.getTime() && Date.now() - last.startedAt < WC_WEBHOOK_READ_REUSE_MS,
      )
    }

    const parentOf = (value: { type?: unknown; parent_id?: unknown }) =>
      value.type === 'variation' && typeof value.parent_id === 'number' && value.parent_id > 0 ? value.parent_id : null

    let targetId = parentOf(delivered) ?? delivered.id
    let startedAt = 0
    let product: WcFullProduct | null = null
    // At most two reads: a body that does not say it is a variation is followed to its parent by what WooCommerce answers.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (alreadyRead(targetId)) return { success: true }
      startedAt = Date.now()
      const { data, error } = await wcFetch(`/products/${targetId}`, {}, creds)
      if (error) {
        return /^WC API error: 404\b/.test(error)
          ? { success: true, gone: true }
          : { success: false, error: `Could not read WooCommerce product ${targetId}: ${error}` }
      }
      product = data as WcFullProduct | null
      if (!product || product.id !== targetId || typeof product.type !== 'string' || typeof product.status !== 'string'
        || typeof product.name !== 'string') {
        return { success: false, error: `WooCommerce returned an unusable answer for product ${targetId}` }
      }
      const parentId = parentOf(product)
      if (parentId === null) break
      targetId = parentId
    }
    if (!product || product.id !== targetId || product.type === 'variation') {
      return { success: false, error: `WooCommerce did not return the parent product of ${delivered.id}` }
    }

    const result = await syncWcProductToIms(product, syncVersion, undefined, { skipArchivedUnpublished: true })
    if (result.success) {
      recentReads.delete(targetId)
      recentReads.set(targetId, { startedAt, syncVersion })
      const oldest = recentReads.keys().next().value
      if (recentReads.size > MAX_REMEMBERED_READS && oldest !== undefined) recentReads.delete(oldest)
    }
    return result
  } catch (error) {
    // A timeout or a dropped connection: the delivery is retried.
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}
