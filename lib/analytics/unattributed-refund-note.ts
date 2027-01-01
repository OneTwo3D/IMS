/**
 * The sentence a report states beside refunded money that no refund line carries (the refund's total differs from its lines, or it has no lines).
 * Import-free: used by pages in the browser too. Pass each amount as it is to be shown, or null where there is none.
 */
export function unattributedRefundNote(excludingVat: string | null, asRecorded: string | null): string | null {
  const amounts = [
    excludingVat == null ? null : `${excludingVat} excluding VAT`,
    asRecorded == null ? null : `${asRecorded} on the basis it was recorded on (it could not be converted)`,
  ].filter((part) => part != null)
  if (amounts.length === 0) return null
  return `Refunded money on no refund line: ${amounts.join(' and ')}. A refund's total differs from its lines, or it has no lines. It belongs to no one product and is in no product figure, so the figures it could belong to are not exact.`
}
