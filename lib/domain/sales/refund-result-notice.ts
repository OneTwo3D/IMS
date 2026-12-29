/**
 * WHAT THE REFUND DIALOG SAYS WHEN THE SERVER RECORDED SOMETHING ELSE THAN IT PREVIEWED: at most one notice, '' for none. No imports: the dialog
 * is a client component.
 */
export function refundResultNotice(
  input: {
    previewNet: number
    previewGross: number
    /** `closingAdjustment` of the preview: not 0 where it showed what is left of the order instead of the lines' own figure. */
    previewClosingAdjustment: number
    recordedNet?: number | null
    /** The server's figure where the refund took the last of the order (`closingGross`). */
    closingGross?: number | null
  },
  money: (amount: number) => string,
): string {
  const differs = (a: number, b: number) => Math.abs(a - b) > 0.005
  if (input.recordedNet != null && differs(input.recordedNet, input.previewNet)) {
    const recorded = `The refund was recorded at ${money(input.recordedNet)} net, not the ${money(input.previewNet)} previewed (an earlier refund landed first).`
    // The credit note can still show the lines' own figure where the closing one applies.
    return input.closingGross != null
      ? `${recorded} It takes the last of the order, and what is left of its total is ${money(input.closingGross)} incl. VAT. Pay back no more than that.`
      : `${recorded} The credit note shows the recorded figures.`
  }
  if (input.closingGross != null) {
    return differs(input.closingGross, input.previewGross)
      ? `This refund takes the last of the order, and what is left of its total is ${money(input.closingGross)} incl. VAT, not the ${money(input.previewGross)} previewed. Pay back no more than that.`
      : ''
  }
  return input.previewClosingAdjustment !== 0
    ? `The preview showed ${money(input.previewGross)} incl. VAT as what is left of the order, but the refund was recorded without that figure. Check the credit note's total before you pay anything back.`
    : ''
}
