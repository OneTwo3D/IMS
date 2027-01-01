/** THE LIST OF EMAIL KINDS. A new kind is one template file beside this one, its message keys, and one line here. */
import { delivered } from './delivered'
import { dispatched } from './dispatched'
import { invoice } from './invoice'
import { orderConfirmation } from './order-confirmation'
import { partShipment } from './part-shipment'
import { quotation } from './quotation'
import { refund } from './refund'

export const EMAIL_TEMPLATES = {
  'order-confirmation': orderConfirmation,
  dispatched,
  'part-shipment': partShipment,
  delivered,
  refund,
  invoice,
  quotation,
} as const

export type EmailKind = keyof typeof EMAIL_TEMPLATES

export type EmailData<Kind extends EmailKind> = Parameters<(typeof EMAIL_TEMPLATES)[Kind]>[0]
