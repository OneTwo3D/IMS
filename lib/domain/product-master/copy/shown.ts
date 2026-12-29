import type { Prisma } from '@/app/generated/prisma/client'

/**
 * The products that are shown to the public: a publication, neither the shop (R265) nor a person (R282) has stopped showing it, not archived; and the same of its parent, which needs no
 * publication. Kept apart from publish.ts because the product list's filter is built from it too (lib/products/list-filter.ts).
 */
export const SHOWN_TO_PUBLIC = {
  publications: { some: {} },
  shopHiddenSince: null,
  hiddenByPersonAt: null,
  lifecycleStatus: { not: 'ARCHIVED' },
  OR: [{ parentId: null }, { parent: { is: { lifecycleStatus: { not: 'ARCHIVED' }, shopHiddenSince: null, hiddenByPersonAt: null } } }],
} satisfies Prisma.ProductWhereInput
