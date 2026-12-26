import { checkCurrencyCode, type CartFault } from '../basket/input'

/**
 * THE VALUES A CALLER OF A CHECKOUT GIVES, checked as the basket's are (basket/input.ts): a field and a `why`, never the value.
 */

export const MAX_EXPECTED_TOTAL = 40
export const MAX_RETURN_URL = 2000
export const MAX_HINT = 64

/** `expectedTotal` (a decimal string, as the quote's `amountDue`) and `expectedCurrency` of a start. */
export function checkStartValues(values: { expectedTotal?: unknown; expectedCurrency?: unknown }): CartFault[] {
  const faults: CartFault[] = []
  const { expectedTotal: total, expectedCurrency: currency } = values
  if (total === undefined || total === null || total === '') faults.push({ field: 'expectedTotal', why: 'required' })
  else if (typeof total !== 'string') faults.push({ field: 'expectedTotal', why: 'format' })
  else if (total.length > MAX_EXPECTED_TOTAL) faults.push({ field: 'expectedTotal', why: 'too_long' })
  else if (!/^\d+(\.\d+)?$/.test(total)) faults.push({ field: 'expectedTotal', why: 'format' })
  const found: CartFault[] = []
  checkCurrencyCode(currency, found)
  faults.push(...found.map(({ why }) => ({ field: 'expectedCurrency', why })))
  return faults
}

/**
 * The address a provider sends the customer back to, as it is passed on (written out by the parser), or null where none is given. https only, with no
 * user name or password; http on `localhost` where `localAllowed`, which is where the dummy provider is.
 */
function returnAddress(value: unknown, localAllowed: boolean): { url: string | null } | { why: 'format' | 'too_long' } {
  if (value === undefined || value === null) return { url: null }
  if (typeof value !== 'string') return { why: 'format' }
  if (value.length > MAX_RETURN_URL) return { why: 'too_long' }
  // The parser drops tabs and line ends and reads `https:host` as an address: both are refused before it sees them.
  if (!/^https?:\/\/[^\x00-\x20\x7f]+$/i.test(value) || !URL.canParse(value)) return { why: 'format' }
  const url = new URL(value)
  const local = localAllowed && url.protocol === 'http:' && url.hostname === 'localhost'
  if ((url.protocol !== 'https:' && !local) || url.username !== '' || url.password !== '') return { why: 'format' }
  return url.href.length > MAX_RETURN_URL ? { why: 'too_long' } : { url: url.href }
}

/** `returnUrl` and `hint` of a payment. `dummy`: the dummy provider takes it. Only it may be returned to `localhost`, and only it is given a hint. */
export function checkPayValues(values: { returnUrl?: unknown; hint?: unknown }, dummy: boolean): { faults: CartFault[]; returnUrl: string | null; hint: string | undefined } {
  const faults: CartFault[] = []
  const back = returnAddress(values.returnUrl, dummy)
  if ('why' in back) faults.push({ field: 'returnUrl', why: back.why })
  const hint = dummy ? (values.hint ?? undefined) : undefined
  if (hint !== undefined && typeof hint !== 'string') faults.push({ field: 'hint', why: 'format' })
  else if (hint !== undefined && hint.length > MAX_HINT) faults.push({ field: 'hint', why: 'too_long' })
  return { faults, returnUrl: 'url' in back ? back.url : null, hint: typeof hint === 'string' ? hint : undefined }
}
