/**
 * The words for a refund given back partly in money and partly in store credit (refund-money-split.ts). Imports nothing, so a page may use it.
 */
export const refundSplitText = (money: string, storeCredit: string): string => `${money} in money, ${storeCredit} as store credit`

/** A refund of `gross` cut money first, in plain numbers for a preview; null where all of it is money. */
export function previewRefundSplit(gross: number, moneyLeft: number): { money: number; storeCredit: number } | null {
  const money = Math.max(0, Math.min(gross, moneyLeft))
  const storeCredit = Math.round((gross - money) * 10_000) / 10_000
  return storeCredit > 0 ? { money, storeCredit } : null
}
