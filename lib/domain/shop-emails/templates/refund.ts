import { formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { itemBlocks, orderLinkBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData } from './types'

export type RefundData = OrderEmailData & {
  currency: string
  /** What was paid back, as a positive amount. */
  amount: string
  items?: ItemData[]
  /** Where the money went, as the payment service names itself ("PayPal"). */
  paidTo?: string | null
  /** The credit note that goes with the mail, when it is ready. */
  attachedCreditNoteNumber?: string | null
}

export const refund: EmailTemplate<RefundData> = (data, context) => {
  const { t, language } = context
  const amount = formatMoneyIn(data.amount, data.currency, language)
  const blocks: EmailBlock[] = [
    { type: 'text', text: t('refund.intro', { order: data.orderNumber, amount }) },
    ...(data.paidTo ? [{ type: 'text', text: t('refund.paidTo', { method: data.paidTo }) } as const] : []),
    { type: 'text', text: t('refund.timing') },
    ...itemBlocks(data.items ?? [], t('refund.items'), context),
    ...(data.attachedCreditNoteNumber ? [{ type: 'text', text: t('refund.attached', { number: data.attachedCreditNoteNumber }) } as const] : []),
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('refund.subject', { order: data.orderNumber }), blocks }
}
