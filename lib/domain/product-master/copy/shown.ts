import type { Prisma } from '@/app/generated/prisma/client'
import { WEBSHOP_HIDDEN_PRODUCT_STATUSES } from '@/lib/products/lifecycle'

/**
 * The products that are shown to the public: a publication, neither the shop (R265) nor a person (R282) has stopped showing it, neither archived nor a Component (a part that is never sold on its own); and the same of its parent, which needs no
 * publication. Kept apart from publish.ts because the product list's filter is built from it too (lib/products/list-filter.ts).
 */
export const SHOWN_TO_PUBLIC = {
  publications: { some: {} },
  shopHiddenSince: null,
  hiddenByPersonAt: null,
  lifecycleStatus: { notIn: WEBSHOP_HIDDEN_PRODUCT_STATUSES },
  OR: [{ parentId: null }, { parent: { is: { lifecycleStatus: { notIn: WEBSHOP_HIDDEN_PRODUCT_STATUSES }, shopHiddenSince: null, hiddenByPersonAt: null } } }],
} satisfies Prisma.ProductWhereInput
