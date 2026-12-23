/**
 * "DID THE GOODS COME BACK?" On a partly shipped order IMS cannot tell whether a refund is for units that came back or
 * units that will never be sent, so the person refunding says. Used by the refund dialog and the refund action; no
 * database access here.
 */
export type GoodsCameBackAnswer = 'yes' | 'no' | ''

export const REFUND_GOODS_QUESTION = 'Did the goods come back?'
export const REFUND_GOODS_QUESTION_UNANSWERED = 'This order is only partly shipped. Answer "Did the goods come back?" before refunding.'
export const REFUND_GOODS_WAREHOUSE_MISSING = 'Choose the warehouse the goods came back to.'
export const REFUND_GOODS_WAREHOUSE_UNWANTED = 'You answered that the goods did not come back, so no return warehouse can be set.'

/** The return warehouse the dialog starts with: none on a partly shipped order, so nothing is assumed to be back. */
export function initialReturnWarehouseId(input: { partlyShipped: boolean; anyShipped: boolean; defaultWarehouseId: string }): string {
  return !input.partlyShipped && input.anyShipped ? input.defaultWarehouseId : ''
}

/** Why the refund cannot be sent yet, or null. An order that is not partly shipped is never asked. */
export function returnQuestionRefusal(input: { partlyShipped: boolean; goodsCameBack: boolean | undefined; returnWarehouseId: string | undefined }): string | null {
  if (!input.partlyShipped) return null
  if (typeof input.goodsCameBack !== 'boolean') return REFUND_GOODS_QUESTION_UNANSWERED
  if (input.goodsCameBack && !input.returnWarehouseId) return REFUND_GOODS_WAREHOUSE_MISSING
  if (!input.goodsCameBack && input.returnWarehouseId) return REFUND_GOODS_WAREHOUSE_UNWANTED
  return null
}

export function goodsCameBackValue(answer: GoodsCameBackAnswer): boolean | undefined {
  return answer === '' ? undefined : answer === 'yes'
}

/** What the dialog sends: a warehouse chosen before the answer was changed to No is not sent. */
export function returnWarehouseToSend(input: { partlyShipped: boolean; answer: GoodsCameBackAnswer; returnWarehouseId: string }): string | undefined {
  if (input.partlyShipped && input.answer !== 'yes') return undefined
  return input.returnWarehouseId || undefined
}

/**
 * The server refused because IMS says the order is partly shipped and no answer came with it. A page loaded before the
 * first shipment does not show the question, so it must fetch the order again to be able to ask it.
 */
export function refundRefusalNeedsReload(error: string | undefined): boolean {
  return error === REFUND_GOODS_QUESTION_UNANSWERED
}
