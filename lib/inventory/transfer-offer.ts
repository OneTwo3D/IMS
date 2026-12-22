import type { ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import { isOperationalProductStatus } from '@/lib/products/lifecycle'

/** Product types that hold no stock of their own, so there is nothing to move. */
const UNSTOCKED: readonly ProductType[] = ['VARIABLE', 'NON_INVENTORY', 'KIT']

/**
 * Whether a product's page offers Transfer stock: a stocked product, two warehouses to move it between, a user who may create
 * transfers, and a lifecycle status createTransfer accepts (the same check, so an archived product gets no form it would refuse).
 */
export function canOfferProductTransfer(input: {
  type: ProductType
  lifecycleStatus: ProductLifecycleStatus
  warehouseCount: number
  mayTransfer: boolean
}): boolean {
  return !UNSTOCKED.includes(input.type) && isOperationalProductStatus(input.lifecycleStatus) && input.warehouseCount >= 2 && input.mayTransfer
}
