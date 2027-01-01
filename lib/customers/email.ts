// Browser-safe: used by the customer form and by the server actions behind it. Keep the imports to zod only.
import { z } from 'zod'

const emailSchema = z.email()

export const INVALID_CUSTOMER_EMAIL_ERROR = 'Enter a valid email address, for example name@example.com, or leave it empty.'

/** True for a blank value (the email is optional) or a well-formed address. */
export function isAcceptableCustomerEmail(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '' || emailSchema.safeParse(trimmed).success
}
