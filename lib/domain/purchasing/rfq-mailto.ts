/**
 * The fallback for "Email RFQ" while emailing suppliers from IMS is switched off: a mailto: link for the operator's own mail client.
 * A mailto: cannot carry an attachment, so the text never claims one; it tells the operator to attach the RFQ PDF downloaded from the page.
 */
export function buildRfqMailtoLink(input: { email: string; reference: string; supplierName: string }): string {
  const subject = encodeURIComponent(`Request for Quotation — ${input.reference}`)
  const body = encodeURIComponent(
    `Dear ${input.supplierName},\n\n` +
    `Our Request for Quotation ${input.reference} is attached as a PDF. [Attach the RFQ PDF downloaded from the purchase order page before sending.]\n\n` +
    `We would appreciate your best prices for the listed items, including lead time and shipping costs.\n\n` +
    `Kind regards`,
  )
  return `mailto:${input.email}?subject=${subject}&body=${body}`
}
