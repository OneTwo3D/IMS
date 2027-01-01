/**
 * The dated history of a purchase order, built only from dates that are stored. A step with no stored date (shipped,
 * closed, cancelled) is not listed. Import-free, so the client component and a unit test can both use it.
 */
export type PoTimelineInput = {
  createdAt: string
  createdByName: string | null
  rfqSentAt: string | null
  approvedAt: string | null
  approvedByName: string | null
  approvalState: string
  poSentAt: string | null
  receivedAt: string | null
  receipts: { id: string; receivedAt: string; lines: { qtyReceived: number }[] }[]
  returns: { id: string; returnedAt: string; shippedAt: string | null; lines: { qtyReturned: number }[] }[]
  invoices: { id: string; createdAt: string; paidAt: string | null }[]
  supplierCreditNotes: { id: string; postedAt: string | null }[]
}

export type PoTimelineEvent = { key: string; at: string; label: string; detail?: string }

const units = (total: number) => `${Number(total.toFixed(4))} unit${total === 1 ? '' : 's'}`

export function poTimelineEvents(po: PoTimelineInput): PoTimelineEvent[] {
  const events: PoTimelineEvent[] = []
  const add = (key: string, at: string | null, label: string, detail?: string) => {
    if (at) events.push({ key, at, label, detail })
  }
  add('created', po.createdAt, 'Order created', po.createdByName ? `by ${po.createdByName}` : undefined)
  add('rfq', po.rfqSentAt, 'RFQ sent')
  add('approved', po.approvedAt, 'Approved', [
    po.approvedByName ? `by ${po.approvedByName}` : '',
    po.approvalState === 'AWAITING' ? '(changed since: needs approval again)' : '',
  ].filter(Boolean).join(' ') || undefined)
  add('sent', po.poSentAt, 'PO sent')
  for (const r of po.receipts) add(`receipt-${r.id}`, r.receivedAt, 'Goods received', units(r.lines.reduce((s, l) => s + l.qtyReceived, 0)))
  // An order marked received with no receipt on it (booked in by the stock sync, or imported).
  if (po.receipts.length === 0) add('received', po.receivedAt, 'Marked received')
  for (const r of po.returns) {
    add(`return-${r.id}`, r.returnedAt, 'Return recorded', units(r.lines.reduce((s, l) => s + l.qtyReturned, 0)))
    add(`return-shipped-${r.id}`, r.shippedAt, 'Return sent to supplier')
  }
  for (const inv of po.invoices) {
    add(`bill-${inv.id}`, inv.createdAt, 'Supplier bill entered')
    add(`bill-paid-${inv.id}`, inv.paidAt, 'Supplier bill marked paid')
  }
  for (const cn of po.supplierCreditNotes) add(`credit-${cn.id}`, cn.postedAt, 'Supplier credit note posted')
  return events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
}
