import { formatDayIn, formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { orderLinkBlocks } from './shared'
import type { EmailTemplate, OrderEmailData } from './types'

export type QuotationData = OrderEmailData & {
  currency: string
  total: string
  /** YYYY-MM-DD; the last day the prices stand, when the quote states one. */
  validUntil?: string | null
}

/** A quotation states no payment terms: nothing is owed on an offer. */
export const quotation: EmailTemplate<QuotationData> = (data, context) => {
  const { t, language } = context
  const number = data.orderNumber
  const blocks: EmailBlock[] = [
    { type: 'text', text: t('quotation.intro', { number }) },
    {
      type: 'rows',
      rows: [
        { label: t('quotation.number'), value: number },
        ...(data.validUntil ? [{ label: t('quotation.validUntil'), value: formatDayIn(data.validUntil, language) }] : []),
        { label: t('totals.total'), value: formatMoneyIn(data.total, data.currency, language), strong: true },
      ],
    },
    { type: 'text', text: t('quotation.notAnOrder') },
    { type: 'text', text: t('quotation.goAhead') },
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('quotation.subject', { number }), blocks }
}
