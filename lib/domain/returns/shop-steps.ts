/**
 * WHICH CASES THE WEBSHOP REFUNDS. "Cancel with refund" records on the case that the shop gave its own steps (revoking what the units gave,
 * store credit). Where the refund could not be made at once, it must still be made with those steps, or by a person who knowingly goes
 * without them. Import-free and pure.
 */
export const CANCEL_WITH_REFUND_EVENT = 'cancel_with_refund'
export const REFUND_WITHOUT_SHOP_STEPS_EVENT = 'refund_without_shop_steps'

export const SHOP_MAKES_REFUND = 'The webshop makes this refund, with its store credit and gift card steps. Nothing was saved. To refund without them, use "Refund without the shop\'s steps" on the case.'

export function shopMakesRefund(events: ReadonlyArray<{ code: string; data: unknown }>): boolean {
  return events.some((event) => event.code === CANCEL_WITH_REFUND_EVENT && (event.data as { shopSteps?: boolean } | null)?.shopSteps === true)
}

export const SHOP_REFUND_WITHDRAWN = 'A person withdrew a refund of this case, so the webshop must not ask for it again: its steps could run twice. Nothing was saved. If it is still due, request it from the case page.'

type CaseEvent = { code: string; data: unknown }

/** A withdrawal the shop made itself runs its own `beforeWithdraw` step; one without it is a person's decision. */
const byPerson = (event: CaseEvent): boolean => event.code === 'refund_withdrawn' && (event.data as { byShop?: boolean } | null)?.byShop !== true

export function personWithdrewRefund(events: ReadonlyArray<CaseEvent>): boolean {
  return events.some(byPerson)
}

/** A person's withdrawal is the last thing that happened to the case's refunds. `events` oldest first. */
export function refundStandsWithdrawn(events: ReadonlyArray<CaseEvent>): boolean {
  const last = events.filter((event) => event.code === 'refund_requested' || event.code === 'refund_withdrawn').at(-1)
  return last !== undefined && byPerson(last)
}

export function shopRefundOf(events: ReadonlyArray<CaseEvent>): 'makes' | 'withdrawn' | undefined {
  if (!shopMakesRefund(events)) return undefined
  return refundStandsWithdrawn(events) ? 'withdrawn' : 'makes'
}
