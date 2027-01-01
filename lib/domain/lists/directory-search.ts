/**
 * What the Customers and Suppliers lists search, and the same rule as a database filter, so the top-bar search finds
 * the rows the list finds. The lists filter in the browser (a case-insensitive "contains" on each field). Browser safe.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { escapeLikePattern } from '@/lib/domain/lists/order-list-query'

const has = (value: string | null | undefined, needle: string) => (value ?? '').toLowerCase().includes(needle)
const ci = (value: string) => ({ contains: escapeLikePattern(value), mode: 'insensitive' as const })

export function customerListMatches(c: { fullName: string; email: string | null; company: string | null }, search: string): boolean {
  if (!search) return true
  const q = search.toLowerCase()
  return has(c.fullName, q) || has(c.email, q) || has(c.company, q)
}

export function customerSearchWhere(q: string): Prisma.CustomerWhereInput {
  // The list matches the full name "first last": a term with a space can end the first name and start the last.
  const acrossNames: Prisma.CustomerWhereInput[] = []
  for (let i = q.indexOf(' '); i !== -1; i = q.indexOf(' ', i + 1)) {
    const first = q.slice(0, i)
    const last = q.slice(i + 1)
    acrossNames.push({
      AND: [
        { firstName: { endsWith: escapeLikePattern(first), mode: 'insensitive' } },
        { lastName: { startsWith: escapeLikePattern(last), mode: 'insensitive' } },
      ],
    })
  }
  return { OR: [{ firstName: ci(q) }, { lastName: ci(q) }, { company: ci(q) }, { email: ci(q) }, ...acrossNames] }
}

export function supplierListMatches(s: { name: string; contactName: string | null; email: string | null }, search: string): boolean {
  const q = search.trim().toLowerCase()
  if (!q) return true
  return has(s.name, q) || has(s.contactName, q) || has(s.email, q)
}

export function supplierSearchWhere(q: string): Prisma.SupplierWhereInput {
  return { OR: [{ name: ci(q) }, { contactName: ci(q) }, { email: ci(q) }] }
}
