import type { EmailBlock } from '../layout'
import { formatNumberIn } from '../locale'
import type { ItemData, OrderEmailData, TemplateContext, TrackingData } from './types'

export function itemBlocks(items: ItemData[], heading: string, context: TemplateContext): EmailBlock[] {
  if (items.length === 0) return []
  return [
    { type: 'heading', text: heading },
    { type: 'list', items: items.map((item) => `${formatNumberIn(item.quantity, context.language)} × ${item.name}`) },
  ]
}

export function trackingBlocks(tracking: TrackingData[], { t }: TemplateContext): EmailBlock[] {
  return tracking.flatMap((parcel): EmailBlock[] => [
    { type: 'text', text: parcel.carrier ? t('tracking.withCarrier', { carrier: parcel.carrier, number: parcel.number }) : t('tracking.number', { number: parcel.number }) },
    ...(parcel.url ? [{ type: 'button', label: t('tracking.button'), url: parcel.url } as const] : []),
  ])
}

export function orderLinkBlocks(data: OrderEmailData, { t }: TemplateContext): EmailBlock[] {
  return data.orderUrl ? [{ type: 'button', label: t('common.viewOrder'), url: data.orderUrl }] : []
}
