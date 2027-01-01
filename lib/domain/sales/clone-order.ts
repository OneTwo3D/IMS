/** Which orders the new order form can be pre-filled from (Clone), and what it must point out. Browser safe. */
import { isSellableProductStatus } from '@/lib/products/lifecycle'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'

export const ERASED_ORDER_CLONE_REFUSAL = 'This order\'s personal data was erased and it cannot be cloned; create a new order.'

/** Why Clone cannot open the form for this order, or null. */
export function cloneRefusal(order: { erased?: boolean; lines: ReadonlyArray<{ productId: string | null; sku: string; description: string }> }): string | null {
  if (order.erased) return ERASED_ORDER_CLONE_REFUSAL
  if (order.lines.length === 0) return 'This order has no lines, so there is nothing to clone. Create a new order instead.'
  const other = order.lines.filter((line) => !line.productId)
  if (other.length === 0) return null
  return `This order cannot be cloned: it has lines that are not products (${other.map((line) => line.sku || line.description).join(', ')}), such as a fee from the shop, and the order form cannot hold them. Create a new order and add the products.`
}

/** Why a product in each status cannot be sold; {@link isSellableProductStatus} decides whether it can. */
const WHY_UNSELLABLE: Record<ProductLifecycleStatus, string> = {
  ACTIVE: 'is not on sale',
  EOL: 'is not on sale',
  DRAFT: 'is still a draft product',
  ARCHIVED: 'is archived',
  COMPONENT: 'is a component that is not sold on its own',
}

/** The note on a copied line whose product cannot be sold any more, or null. The server refuses the order while such a line is on it. */
export function unsellableLineNote(status: ProductLifecycleStatus | undefined): string | null {
  if (status === undefined || isSellableProductStatus(status)) return null
  return `This product ${WHY_UNSELLABLE[status]} and cannot be sold. Remove the line to save the order.`
}
