/**
 * The marker a link's last error starts with when its warehouse order was PROVED to be this order's own, the customer had withdrawn it, and the
 * cancel (or hold) could not be confirmed. The exception inbox keys its wording on it: the order is ours, so the instruction is "cancel it in the
 * warehouse", never "check whether it is ours".
 */
export const WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX = 'Withdrawn order not cancelled:'

export function isWithdrawnCancelUnconfirmed(lastError: string | null | undefined): boolean {
  return typeof lastError === 'string' && lastError.startsWith(WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX)
}
