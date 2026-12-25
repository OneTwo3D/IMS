/**
 * HOW MUCH OF A SUPPLIER BILL MAY BE CREDITED. One rule for recording a credit note, posting a draft, drafting a supplier return's credit
 * and editing the bill.
 *
 * The writers read the room INSIDE their transaction, after taking the purchase order's row lock: recording, posting, the supplier return
 * and the bill edit all take that lock, so none of them can use a figure another has since changed.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { billNetPayable } from '@/lib/domain/purchasing/supplier-credit-note'

export type CreditCapBill = {
  totalForeign: DecimalInput
  lines: ReadonlyArray<{ totalForeign: DecimalInput; taxRateValue?: DecimalInput | null; taxReverseCharge?: boolean | null }>
}

/** The bill columns the ceiling is worked out from. */
export const CREDIT_CAP_BILL_SELECT = {
  totalForeign: true,
  lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
} as const

/**
 * A bill with reverse-charge lines stores a total that includes the VAT it accounts for itself, which is not owed to the supplier: its credits
 * are capped at the NET PAYABLE (reverse-charge lines at their net, the rest at net plus VAT). Lines booked before the treatment was
 * recorded carry no flag and count at the stored total.
 */
export function supplierCreditCeilingForeign(bill: CreditCapBill, currency: string): number {
  if (!bill.lines.some((l) => l.taxReverseCharge === true)) return Number(bill.totalForeign)
  return billNetPayable(bill.lines.map((l) => ({
    taxType: undefined, rate: Number(l.taxRateValue ?? 0), reverseCharge: l.taxReverseCharge === true, net: Number(l.totalForeign),
  })), currency)
}

/** What has been posted against the bill already, not counting `excludeId` (the note being posted). */
export async function postedSupplierCreditForeign(
  client: Pick<Prisma.TransactionClient, 'supplierCreditNote'>,
  invoiceId: string,
  excludeId?: string,
): Promise<number> {
  const posted = await client.supplierCreditNote.aggregate({
    where: { purchaseInvoiceId: invoiceId, status: 'POSTED', ...(excludeId ? { id: { not: excludeId } } : {}) },
    _sum: { amountForeign: true },
  })
  return Number(posted._sum.amountForeign ?? 0)
}

/** True when `amount` does not fit in what is left of `ceiling` after `credited`. */
export function exceedsCreditRoom(amount: DecimalInput, ceiling: number, credited: number): boolean {
  return toDecimal(amount).gt(toDecimal(ceiling).sub(toDecimal(credited)).add('0.0001'))
}

/** A bill edit that would leave less on the bill than has already been posted against it as supplier credit. */
export class PurchaseBillBelowPostedCreditError extends Error {
  constructor(posted: number, ceiling: number) {
    super(`Supplier credit of ${posted.toFixed(2)} has already been posted against this bill, and the edit would allow only ${ceiling.toFixed(2)}. `
      + 'Nothing was changed.')
    this.name = 'PurchaseBillBelowPostedCreditError'
  }
}
