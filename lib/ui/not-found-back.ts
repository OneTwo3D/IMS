/** The "Back to ..." link of the in-app not-found page: the list of the section the address is in, if the role may open it. */
import { mayRoleOpenPath } from '@/lib/auth/return-path'
import { landingForRole } from '@/lib/permissions'

type BackLink = { href: string; label: string }

/** Longest prefix first. */
const SECTION_LISTS: ReadonlyArray<BackLink & { prefix: string }> = [
  { prefix: '/sales/contacts', href: '/sales/contacts', label: 'Back to customers' },
  { prefix: '/sales', href: '/sales', label: 'Back to sales orders' },
  { prefix: '/purchase-orders/suppliers', href: '/purchase-orders/suppliers', label: 'Back to suppliers' },
  { prefix: '/purchase-orders', href: '/purchase-orders', label: 'Back to purchase orders' },
  { prefix: '/inventory', href: '/inventory', label: 'Back to inventory' },
  { prefix: '/manufacturing', href: '/manufacturing', label: 'Back to manufacturing' },
  { prefix: '/supplier/orders', href: '/supplier/orders', label: 'Back to purchase orders' },
  { prefix: '/supplier/products', href: '/supplier/products', label: 'Back to my products' },
  { prefix: '/help', href: '/help', label: 'Back to help' },
]

export function notFoundBackLink(pathname: string, role: string | null | undefined): BackLink {
  const section = SECTION_LISTS.find(({ prefix }) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  // The list itself being the missing address would make the link lead straight back here.
  if (section && role && pathname !== section.href && mayRoleOpenPath(section.href, role)) {
    return { href: section.href, label: section.label }
  }
  const { href, label } = landingForRole(role)
  return { href, label }
}
