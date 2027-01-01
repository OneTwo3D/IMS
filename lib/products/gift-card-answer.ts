/**
 * The product page and form's words for `Product.giftCard`: true Yes, false No, null Not answered. No imports, so that
 * the browser form may use it.
 */
export type GiftCardAnswer = 'yes' | 'no' | ''

export const GIFT_CARD_ANSWER_LABELS: Record<GiftCardAnswer, string> = { yes: 'Yes', no: 'No', '': 'Not answered' }

export function giftCardAnswerOf(giftCard: boolean | null | undefined): GiftCardAnswer {
  return giftCard === true ? 'yes' : giftCard === false ? 'no' : ''
}

/** What a submitted form says: null where it says nothing (no field, Not answered, anything else), which writes nothing. */
export function readGiftCardAnswer(value: unknown): boolean | null {
  return value === 'yes' ? true : value === 'no' ? false : null
}
