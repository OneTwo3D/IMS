import { db } from '@/lib/db'
import { done, id, lockRows, log, refuse, taxonomyGate, transaction, type Door, type TaxonomyResult } from './common'
import { deleteTerm, saveTerm, type TermCopy, type TermInput, type TermKind } from './terms'

/** BRANDS. `logoMediaKey` is filled by nothing yet: the media store holds pictures of products only. */
export type BrandView = { id: string; name: string; copy: TermCopy; productCount: number }

const BRAND: TermKind = { noun: 'brand', logged: 'brand', table: 'brands', rows: (tx) => tx.brand, used: (tx, brandId) => tx.product.count({ where: { brandId } }) }

export async function saveBrand(input: TermInput, userId: string | undefined, door: Door = 'person'): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> {
  return saveTerm(BRAND, input, userId, door)
}

export async function deleteBrand(brandId: string, userId: string): Promise<TaxonomyResult<void>> {
  return deleteTerm(BRAND, brandId, userId)
}

/** `expected`: the brand the screen showed; where the stored one is another by now, nothing is written. */
export async function setProductBrand(productId: string, brandId: string | null, userId: string | undefined, door: Door = 'person', expected?: string | null): Promise<TaxonomyResult<void>> {
  if (brandId !== null && !id.safeParse(brandId).success) return refuse('invalid', 'There is no such brand.')
  const gate = await taxonomyGate(door)
  if (gate.now) return gate.now
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    changed = false
    const found = brandId === null || (await lockRows(tx, 'brands', [brandId], 'SHARE')).length === 1
    if ((await lockRows(tx, 'products', [String(productId)], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    if (!found) return refuse('invalid', 'There is no such brand.')
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { brandId: true } })
    if (product.brandId === brandId) return done
    if (expected !== undefined && product.brandId !== expected) return refuse('conflict', 'The brand has changed since it was read. Nothing was saved.')
    const barred = await gate.onChange(tx)
    if (barred) return barred
    // Past Prisma on purpose: a brand does not move the product's `updatedAt`, which would make an open CSV edit refuse the row and list it for the scanners.
    await tx.$executeRaw`UPDATE "products" SET "brandId" = ${brandId} WHERE "id" = ${productId}`
    changed = true
    return done
  })
  if (changed) await log({ entityType: 'PRODUCT', entityId: productId, action: 'updated', description: brandId ? 'Set the brand of the product' : 'Removed the brand of the product', userId })
  return result
}

export async function listBrands(): Promise<BrandView[]> {
  const [rows, counts] = await Promise.all([
    db.brand.findMany({ orderBy: [{ nameNormalized: 'asc' }, { id: 'asc' }] }),
    db.product.groupBy({ by: ['brandId'], where: { brandId: { not: null } }, _count: { _all: true } }),
  ])
  const used = new Map(counts.map((row) => [row.brandId, row._count._all]))
  return rows.map((row) => ({ id: row.id, name: row.name, copy: row.copy as TermCopy, productCount: used.get(row.id) ?? 0 }))
}
