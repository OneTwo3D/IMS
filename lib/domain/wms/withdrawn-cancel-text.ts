/**
 * The marker a link's last error starts with when its warehouse order was PROVED to be this order's own, the customer had withdrawn it, and the
 * cancel (or hold) could not be confirmed. The exception inbox keys its wording on it: the order is ours, so the instruction is "cancel it in the
 * warehouse", never "check whether it is ours".
 */
export const WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX = 'Withdrawn order not cancelled:'

export function isWithdrawnCancelUnconfirmed(lastError: string | null | undefined): boolean {
  return typeof lastError === 'string' && lastError.startsWith(WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX)
}

/**
 * The intent IMS recorded in its OWN segment, directly after the marker: `Withdrawn order not cancelled: (hold) ...` or `(cancel)`. Anchored,
 * so error text embedded further along can never change it. A marked text without the segment reads as a cancel.
 */
export function withdrawnCancelIntentOf(lastError: string | null | undefined): 'hold' | 'cancel' | null {
  if (!isWithdrawnCancelUnconfirmed(lastError)) return null
  const match = /^Withdrawn order not cancelled: \((hold|cancel)\) /.exec(lastError as string)
  return match ? (match[1] as 'hold' | 'cancel') : 'cancel'
}
