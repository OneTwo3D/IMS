import { orderLinkBlocks } from './shared'
import type { EmailTemplate, OrderEmailData } from './types'

export type DeliveredData = OrderEmailData

export const delivered: EmailTemplate<DeliveredData> = (data, context) => ({
  subject: context.t('delivered.subject', { order: data.orderNumber }),
  blocks: [
    { type: 'text', text: context.t('delivered.intro', { order: data.orderNumber }) },
    { type: 'text', text: context.t('delivered.problem') },
    ...orderLinkBlocks(data, context),
  ],
})
