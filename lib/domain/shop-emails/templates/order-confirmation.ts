import { countryNameIn, formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { itemBlocks, orderLinkBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData } from './types'

export type OrderConfirmationData = OrderEmailData & {
  currency: string
  items: ItemData[]
  /**
   * Figures as the order states them; a discount is given as a positive amount. The rows above the total must add up to it: figures without VAT
   * come with `vatAdded`, figures with VAT with `vatIncluded`. An order whose parts cannot be shown that way passes the total alone.
   */
  totals: { goods?: string | null; discount?: string | null; delivery?: string | null; vatAdded?: string | null; total: string; vatIncluded?: string | null }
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
        ...(totals.goods ? [{ label: t('totals.goods'), value: money(totals.goods) }] : []),
        ...(totals.discount ? [{ label: t('totals.discount'), value: money(`-${totals.discount}`) }] : []),
        ...(totals.delivery ? [{ label: t('totals.delivery'), value: money(totals.delivery) }] : []),
        ...(totals.vatAdded ? [{ label: t('doc.col.vat'), value: money(totals.vatAdded) }] : []),
        { label: t('totals.total'), value: money(totals.total), strong: true },
        ...(totals.vatIncluded ? [{ label: t('totals.vatIncluded'), value: money(totals.vatIncluded) }] : []),
      ],
    },
    ...(address.length ? [{ type: 'heading', text: t('confirmation.deliveryAddress') } as const, { type: 'lines', lines: address } as const] : []),
    ...(data.pdfAttached ? [{ type: 'text', text: t('confirmation.attached') } as const] : []),
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('confirmation.subject', { order: data.orderNumber }), blocks }
}
