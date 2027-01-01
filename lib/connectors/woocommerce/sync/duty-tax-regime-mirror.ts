/**
 * Store the order's IOSS number and delivery term from its EU VAT stamp and the shop IOSS number setting (see shop-ioss-number.ts).
 * Runs after an import or update. It never decides a regime: an order with no stamp (the Sales Invoices switch off, or not decided yet) is left as it is.
 * It never throws into the import: a failure is logged and the next delivery retries.
 */
import { db } from '@/lib/db'
import { iossFieldsFromRegime, parseShopIossNumber, SHOP_IOSS_NUMBER_SETTING } from '@/lib/domain/accounting/shop-ioss-number'
import { warnShopIossNumberMissing } from '@/lib/domain/accounting/shop-ioss-number-missing'

export async function mirrorIossFromRegime(orderId: string): Promise<void> {
  try {
    const order = await db.salesOrder.findUnique({
      where: { id: orderId },
      select: { euVatRegime: true, euVatRegimeStampedAt: true, iossNumber: true, deliveryTerm: true },
    })
    if (!order || !order.euVatRegimeStampedAt) return
    const row = await db.setting.findUnique({ where: { key: SHOP_IOSS_NUMBER_SETTING } })
    const shopNumber = parseShopIossNumber(row?.value)
    const next = iossFieldsFromRegime(order.euVatRegime, shopNumber)
    if (next.iossNumber !== order.iossNumber || next.deliveryTerm !== order.deliveryTerm) {
      await db.salesOrder.update({ where: { id: orderId }, data: { iossNumber: next.iossNumber, deliveryTerm: next.deliveryTerm } })
    }
    if (order.euVatRegime === 'IOSS' && shopNumber === null) await warnShopIossNumberMissing(orderId)
  } catch (error) {
    console.error(`[wc-ioss-mirror] ${orderId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
