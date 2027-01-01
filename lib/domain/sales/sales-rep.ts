/**
 * WHO MAY BE NAMED AS A SALES ORDER'S REPRESENTATIVE: an active internal user, never a supplier-portal user. SalesOrder.salesRep holds the
 * user's name (renaming or removing a user moves it), so the name is what is checked. Server only.
 *
 * A CSV import carries history (reps who have left, names that never had an account), so it refuses only a name that belongs to supplier
 * accounts. That context is set by the importer on the server; a browser cannot ask for it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { UserRole } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'

export const INTERNAL_USER_ROLES: UserRole[] = Object.values(UserRole).filter((role) => hasPermission(role, 'internal'))

const importing = new AsyncLocalStorage<true>()

export function asSalesImport<T>(run: () => Promise<T>): Promise<T> {
  return importing.run(true, run)
}

/** Why `rep` cannot be saved on an order, or null. The representative the order already has is always kept. */
export async function salesRepRefusal(
  client: Pick<typeof db, 'user'>,
  rep: string | null | undefined,
  storedRep?: string | null,
): Promise<string | null> {
  if (!rep || rep === storedRep) return null
  const accounts = await client.user.findMany({ where: { OR: [{ name: rep }, { email: rep }] }, select: { role: true, active: true } })
  const internal = accounts.filter((a) => INTERNAL_USER_ROLES.includes(a.role))
  const allowed = importing.getStore() ? accounts.length === 0 || internal.length > 0 : internal.some((a) => a.active)
  return allowed ? null : `"${rep}" cannot be the sales representative: choose an active internal user. Nothing was saved.`
}
