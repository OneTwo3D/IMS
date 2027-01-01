import { countryNameIn, formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { itemBlocks, orderLinkBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData } from './types'

export type OrderConfirmationData = OrderEmailData & {
  currency: string
  items: ItemData[]
  /**
   * Figures as the order states them; a discount is given as a positive amount. The rows above the total must add up to it: figures without VAT
   * come with `exclVat` (they are then labelled so) and `vatAdded`, figures with VAT with `vatIncluded`. Store credit used on the order is a
   * positive amount too, taken off above the total. An order whose parts cannot be shown that way passes the total alone.
   */
  totals: { goods?: string | null; discount?: string | null; delivery?: string | null; vatAdded?: string | null; storeCredit?: string | null; total: string; vatIncluded?: string | null; exclVat?: boolean }
  /** The delivery address, line by line, without the country. */
  deliveryAddress?: string[]
  deliveryCountry?: string | null
  /** True when the order confirmation PDF goes with the mail. */
  pdfAttached?: boolean
}

export const orderConfirmation: EmailTemplate<OrderConfirmationData> = (data, context) => {
  const { t, language } = context
  const money = (amount: string) => formatMoneyIn(amount, data.currency, language)
  const { totals } = data
  const address = [...(data.deliveryAddress ?? []), ...(data.deliveryCountry ? [countryNameIn(data.deliveryCountry, language)] : [])]
  const blocks: EmailBlock[] = [
    { type: 'text', text: t('confirmation.intro', { order: data.orderNumber }) },
    ...itemBlocks(data.items, t('confirmation.items'), context),
    {
      type: 'rows',
      rows: [
        ...(totals.goods ? [{ label: t(totals.exclVat ? 'totals.goodsExclVat' : 'totals.goods'), value: money(totals.goods) }] : []),
        ...(totals.discount ? [{ label: t(totals.exclVat ? 'totals.discountExclVat' : 'totals.discount'), value: money(`-${totals.discount}`) }] : []),
        ...(totals.delivery ? [{ label: t(totals.exclVat ? 'totals.deliveryExclVat' : 'totals.delivery'), value: money(totals.delivery) }] : []),
        ...(totals.vatAdded ? [{ label: t('doc.col.vat'), value: money(totals.vatAdded) }] : []),
        ...(totals.storeCredit ? [{ label: t('totals.storeCredit'), value: money(`-${totals.storeCredit}`) }] : []),
        { label: t('totals.total'), value: money(totals.total), strong: true },
        // With store credit taken off, the total is only what was left to pay: the VAT is said to be the order's.
        ...(totals.vatIncluded ? [{ label: t(totals.storeCredit ? 'totals.vatIncludedBeforeCredit' : 'totals.vatIncluded'), value: money(totals.vatIncluded) }] : []),
      ],
    },
    ...(address.length ? [{ type: 'heading', text: t('confirmation.deliveryAddress') } as const, { type: 'lines', lines: address } as const] : []),
    ...(data.pdfAttached ? [{ type: 'text', text: t('confirmation.attached') } as const] : []),
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('confirmation.subject', { order: data.orderNumber }), blocks }
}
