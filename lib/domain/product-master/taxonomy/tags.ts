import { z } from 'zod'

import { db } from '@/lib/db'
import { done, id, idList, invalid, lockRows, log, isImport, refuse, taxonomyGate, transaction, type Door, type TaxonomyResult } from './common'
import { deleteTerm, saveTerm, type TermCopy, type TermInput, type TermKind } from './terms'

/** TAGS. `name` is the English name; the other languages give theirs in `copy`. */
export type TagView = { id: string; name: string; copy: TermCopy; productCount: number }

const TAG: TermKind = { noun: 'tag', logged: 'product tag', table: 'product_tags', rows: (tx) => tx.productTag, used: (tx, tagId) => tx.productTagLink.count({ where: { tagId } }) }

export async function saveTag(input: TermInput, userId: string | undefined, door: Door = 'person'): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> {
  return saveTerm(TAG, input, userId, door)
}

export async function deleteTag(tagId: string, userId: string): Promise<TaxonomyResult<void>> {
  return deleteTerm(TAG, tagId, userId)
}

/** The product's tags become exactly these. `expected`: the tags the screen showed; where the stored ones are others by now, nothing is written. */
export async function setProductTags(args: { productId: string; tagIds: string[]; userId: string | undefined; expected?: readonly string[] }, door: Door = 'person'): Promise<TaxonomyResult<void>> {
  const parsed = z.object({ productId: id, tagIds: idList, userId: isImport(door) ? id.optional() : id }).safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, userId } = parsed.data
  const tagIds = [...new Set(parsed.data.tagIds)].sort()
  const gate = await taxonomyGate(door)
  if (gate.now) return gate.now
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    changed = false
    const found = await lockRows(tx, 'product_tags', tagIds, 'KEY SHARE')
    if ((await lockRows(tx, 'products', [productId], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    if (found.length !== tagIds.length) return refuse('invalid', 'One of the tags does not exist.')
    const stored = (await tx.productTagLink.findMany({ where: { productId }, select: { tagId: true } })).map((row) => row.tagId).sort()
    if (stored.join() === tagIds.join()) return done
    if (args.expected && [...new Set(args.expected)].sort().join() !== stored.join()) return refuse('conflict', 'The tags have changed since they were read. Nothing was saved.')
    const barred = await gate.onChange(tx)
    if (barred) return barred
    await tx.productTagLink.deleteMany({ where: { productId } })
    await tx.productTagLink.createMany({ data: tagIds.map((tagId) => ({ productId, tagId })) })
    changed = true
    return done
  })
  if (changed) await log({ entityType: 'PRODUCT', entityId: productId, action: 'updated', description: `Set the tags of the product (${tagIds.length})`, userId })
  return result
}

export async function listTags(): Promise<TagView[]> {
  const rows = await db.productTag.findMany({ orderBy: [{ nameNormalized: 'asc' }, { id: 'asc' }], include: { _count: { select: { links: true } } } })
  return rows.map((row) => ({ id: row.id, name: row.name, copy: row.copy as TermCopy, productCount: row._count.links }))
}
