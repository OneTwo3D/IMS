/**
 * What the Suppliers list searches, and the same rule as a database filter, so the top-bar search finds the rows the
 * list finds. The list filters in the browser (a case-insensitive "contains" on each field). Browser safe.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { ci, has } from '@/lib/domain/lists/directory-search'

export function supplierListMatches(s: { name: string; contactName: string | null; email: string | null }, search: string): boolean {
  const q = search.trim().toLowerCase()
  if (!q) return true
  return has(s.name, q) || has(s.contactName, q) || has(s.email, q)
}

export function supplierSearchWhere(q: string): Prisma.SupplierWhereInput {
  return { OR: [{ name: ci(q) }, { contactName: ci(q) }, { email: ci(q) }] }
}
