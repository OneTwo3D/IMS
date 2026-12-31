import type { Prisma } from '@/app/generated/prisma/client'
import { WEBSHOP_STATUS_NOT_HIDDEN } from '@/lib/products/lifecycle'

/**
 * The products that are shown to the public: a publication, neither the shop (R265) nor a person (R282) has stopped showing it, neither archived nor a Component (a part that is never sold on its own), in its own status or the effective one; and the same of its parent, which needs no
 * publication. Kept apart from publish.ts because the product list's filter is built from it too (lib/products/list-filter.ts).
 */
export const SHOWN_TO_PUBLIC = {
  publications: { some: {} },
  shopHiddenSince: null,
  hiddenByPersonAt: null,
  ...WEBSHOP_STATUS_NOT_HIDDEN, // of either status, its own and the effective one
  OR: [{ parentId: null }, { parent: { is: { ...WEBSHOP_STATUS_NOT_HIDDEN, shopHiddenSince: null, hiddenByPersonAt: null } } }],
} satisfies Prisma.ProductWhereInput
