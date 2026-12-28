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
