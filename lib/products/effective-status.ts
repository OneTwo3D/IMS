/**
 * The status a product shows, from its own status and the status its parent shows (null: no parent).
 *
 * - An Active parent (or none) imposes nothing: the own status.
 * - Own Archived is always Archived.
 * - Under an End of life parent, own Draft and Component stay (neither may be sold); Active and End of life show End of life.
 * - Under a Draft, Archived or Component parent: the parent's status.
 *
 * Kept free of runtime imports: the product edit form calls it in the browser.
 */
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'

export function effectiveStatus(own: ProductLifecycleStatus, parentStatus: ProductLifecycleStatus | null): ProductLifecycleStatus {
  if (parentStatus === null || parentStatus === 'ACTIVE' || own === 'ARCHIVED') return own
  if (parentStatus === 'EOL') return own === 'DRAFT' || own === 'COMPONENT' ? own : 'EOL'
  return parentStatus
}
