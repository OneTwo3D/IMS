import type { ShopLanguage, Translate } from '../locale'
import type { EmailBlock } from '../layout'

export type TemplateContext = { language: ShopLanguage; t: Translate }

export type EmailContent = { subject: string; blocks: EmailBlock[] }

/** What every order email is about. Nothing here belongs to one shop system: a webshop order fills it as an imported one does. */
export type OrderEmailData = {
  customerName?: string | null
  orderNumber: string
  /** The shop's page of this order; its host must be one the caller allows. */
  orderUrl?: string | null
}

export type ItemData = { name: string; quantity: string }

export type TrackingData = { carrier?: string | null; number: string; url?: string | null }

export type EmailTemplate<Data extends OrderEmailData> = (data: Data, context: TemplateContext) => EmailContent
