import { itemBlocks, orderLinkBlocks, trackingBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData, TrackingData } from './types'

export type DispatchedData = OrderEmailData & { items: ItemData[]; tracking: TrackingData[] }

export const dispatched: EmailTemplate<DispatchedData> = (data, context) => ({
  subject: context.t('dispatched.subject', { order: data.orderNumber }),
  blocks: [
    { type: 'text', text: context.t('dispatched.intro', { order: data.orderNumber }) },
    ...trackingBlocks(data.tracking, context),
    ...itemBlocks(data.items, context.t('parcel.items'), context),
    ...orderLinkBlocks(data, context),
  ],
})
