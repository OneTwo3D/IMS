/**
 * Who a supplier is dealing with: the buyer's company name (Settings > Company), the signed-in supplier's own name, and the
 * address to write to (the purchasing e-mail address, else the company's).
 */
import { db } from '@/lib/db'

export type SupplierPortalBranding = { buyerName: string | null; supplierName: string | null; contactEmail: string | null }

export async function getSupplierPortalBranding(supplierId: string | null | undefined): Promise<SupplierPortalBranding> {
  const [org, purchasesEmail, supplier] = await Promise.all([
    db.organisation.findFirst({ select: { name: true, email: true } }),
    db.setting.findUnique({ where: { key: 'email_purchases_email' }, select: { value: true } }),
    supplierId ? db.supplier.findUnique({ where: { id: supplierId }, select: { name: true } }) : null,
  ])
  return {
    buyerName: org?.name || null,
    supplierName: supplier?.name ?? null,
    contactEmail: purchasesEmail?.value?.trim() || org?.email?.trim() || null,
  }
}
