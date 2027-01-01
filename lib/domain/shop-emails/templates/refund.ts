import { formatMoneyIn } from '../locale'
import type { EmailBlock } from '../layout'
import { itemBlocks, orderLinkBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData } from './types'

export type RefundData = OrderEmailData & {
  currency: string
  /** What was paid back, as a positive amount; null when it is not known (no figure is then stated). */
  amount: string | null
  /** Paid as store credit, not as money. */
  storeCredit?: boolean
  /** False when it is not known that the money went back to a card or account: the e-mail then does not say it will show there. */
  toPaymentAccount?: boolean
  items?: ItemData[]
  /** Items money was given back on with no quantity counted (a price-only refund): named alone, so that no returned unit is implied. */
  adjustedItems?: string[]
  /** Where the money went, as the payment service names itself ("PayPal"). */
  paidTo?: string | null
  /** The credit note that goes with the mail, when it is ready. */
  attachedCreditNoteNumber?: string | null
}

export const refund: EmailTemplate<RefundData> = (data, context) => {
  const { t, language } = context
  const amount = data.amount === null ? null : formatMoneyIn(data.amount, data.currency, language)
  const intro = amount === null
    ? t(data.storeCredit ? 'refund.introStoreCreditNoAmount' : 'refund.introNoAmount', { order: data.orderNumber })
    : t(data.storeCredit ? 'refund.introStoreCredit' : 'refund.intro', { order: data.orderNumber, amount })
  const blocks: EmailBlock[] = [
    { type: 'text', text: intro },
    ...(data.paidTo ? [{ type: 'text', text: t('refund.paidTo', { method: data.paidTo }) } as const] : []),
    ...(data.storeCredit || data.toPaymentAccount === false ? [] : [{ type: 'text', text: t('refund.timing') } as const]),
    ...itemBlocks(data.items ?? [], t('refund.items'), context),
    ...(data.adjustedItems?.length ? [{ type: 'heading', text: t('refund.adjustedItems') } as const, { type: 'list', items: data.adjustedItems } as const] : []),
    ...(data.attachedCreditNoteNumber ? [{ type: 'text', text: t('refund.attached', { number: data.attachedCreditNoteNumber }) } as const] : []),
    ...orderLinkBlocks(data, context),
  ]
  return { subject: t('refund.subject', { order: data.orderNumber }), blocks }
}
