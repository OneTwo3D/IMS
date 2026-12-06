import type { WmsOrderPushInput } from './types'

/**
 * The input for the legacy "{method_id}:{method_title}" form of an order whose courier service is the language-independent
 * key: the legacy name becomes the name sent, and the courier map is consulted against it and the remaining alternates
 * (bare title, method id), never the key. Shared by the create's one retry and by amendments of an order the create moved to
 * that form, so both resolve the same override (and so send the same CourierServiceId). Null when the input carries no key.
 */
export function legacyCourierFormInput(input: WmsOrderPushInput): WmsOrderPushInput | null {
  const legacy = input.courierServiceLegacy
  if (!legacy || !input.courierService || legacy === input.courierService) return null
  return {
    ...input,
    courierService: legacy,
    courierServiceAlternates: (input.courierServiceAlternates ?? []).filter((n) => n !== input.courierService && n !== legacy),
    courierServiceLegacy: null,
  }
}

/**
 * An amendment's order post was ACCEPTED (the courier on the WMS order has changed) but a later step, the line-item
 * reconcile, failed. Carries what the accepted post did, so the caller can still record the courier form and raise the
 * default-courier warning instead of losing them with the thrown error.
 */
/**
 * An amendment the connector refused BEFORE sending anything (no header post, no item write): a recipe it needs could not be obtained. `operatorVisible` is true when
 * a retry cannot change the answer (the warehouse definitively has no usable recipe), so the sweep records it like an unbuildable amendment; false for a transient
 * read failure, which is a plain retry. Either way nothing was sent, so no courier marker is left behind.
 */
export class WmsAmendmentNotSentError extends Error {
  readonly nothingSent = true
  constructor(message: string, readonly operatorVisible: boolean) {
    super(message)
    this.name = 'WmsAmendmentNotSentError'
  }
}

export class WmsOrderUpdatePartialError extends Error {
  constructor(
    message: string,
    readonly applied: { courierForm?: 'NAME' | 'LEGACY' | 'PLACEHOLDER'; courierFormName?: string | null; courierFallback?: boolean },
    /** The SKU put on the wire for each line the failed line reconcile had added or was adding (an add whose reply was lost may have landed) (the amendment's record of what was sent). */
    readonly addedSkus: readonly string[] = [],
  ) {
    super(message)
    this.name = 'WmsOrderUpdatePartialError'
  }
}
