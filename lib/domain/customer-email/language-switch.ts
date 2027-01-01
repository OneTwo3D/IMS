import { db } from '@/lib/db'

/**
 * `customer_language_enabled`: customer e-mails about sales orders (confirmation, invoice, dispatch, part shipment, delivered, quotation) are written in the
 * order's own language from lib/domain/shop-emails. Absent or anything but 'true' is OFF, and then they are exactly what they were. Read when the
 * e-mail is built for sending, so e-mails already queued follow the setting as it is then. Staff and supplier e-mails never read it.
 */
export const CUSTOMER_LANGUAGE_SETTING_KEY = 'customer_language_enabled'

export async function isCustomerLanguageEnabled(): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: CUSTOMER_LANGUAGE_SETTING_KEY }, select: { value: true } })
  return row?.value === 'true'
}
