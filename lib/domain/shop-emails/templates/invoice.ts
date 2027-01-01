import { formatDayIn, formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { orderLinkBlocks } from './shared'
import type { EmailTemplate, OrderEmailData } from './types'

export type InvoiceData = OrderEmailData & {
  invoiceNumber: string
  /** YYYY-MM-DD */
  invoiceDate: string
  currency: string
  total: string
  paid: boolean
  /** YYYY-MM-DD; printed only on an unpaid invoice, and only when the caller knows it. */
  dueDate?: string | null
}

export const invoice: EmailTemplate<InvoiceData> = (data, context) => {
  const { t, language } = context
  const blocks: EmailBlock[] = [
    { type: 'text', text: t('invoice.intro', { invoice: data.invoiceNumber, order: data.orderNumber }) },
    {
      type: 'rows',
      rows: [
        { label: t('doc.invoiceNumber'), value: data.invoiceNumber },
        { label: t('doc.issueDate'), value: formatDayIn(data.invoiceDate, language) },
        { label: t('totals.total'), value: formatMoneyIn(data.total, data.currency, language), strong: true },
      ],
    },
    ...(data.paid ? [{ type: 'text', text: t('invoice.paid') } as const] : []),
    ...(!data.paid && data.dueDate ? [{ type: 'text', text: t('invoice.due', { date: formatDayIn(data.dueDate, language) }) } as const] : []),
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('invoice.subject', { invoice: data.invoiceNumber, order: data.orderNumber }), blocks }
}
