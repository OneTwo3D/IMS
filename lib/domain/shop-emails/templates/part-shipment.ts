import { itemBlocks, orderLinkBlocks, trackingBlocks } from './shared'
import type { EmailTemplate, ItemData, OrderEmailData, TrackingData } from './types'

export type PartShipmentData = OrderEmailData & { items: ItemData[]; tracking: TrackingData[] }

export const partShipment: EmailTemplate<PartShipmentData> = (data, context) => ({
  subject: context.t('part.subject', { order: data.orderNumber }),
  blocks: [
    { type: 'text', text: context.t('part.intro', { order: data.orderNumber }) },
    { type: 'text', text: context.t('part.rest') },
    ...trackingBlocks(data.tracking, context),
    ...itemBlocks(data.items, context.t('parcel.items'), context),
    ...orderLinkBlocks(data, context),
  ],
})
