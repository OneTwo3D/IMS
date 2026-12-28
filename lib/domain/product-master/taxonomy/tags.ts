import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getProductMasterMap } from '../settings'
import { done, heldByWoo, id, idList, invalid, lockRows, log, name, normalised, products, refuse, settle, taxonomyHeld, transaction, type TaxonomyResult } from './common'
import { mergeCopy, takenSlug, termCopySchema, type TermCopy, type TermCopyInput } from './terms'

/** TAGS. `name` is the English name; the other languages give theirs in `copy`. */
const tagSchema = z.object({ id: id.optional(), name, copy: termCopySchema })

export type TagView = { id: string; name: string; copy: TermCopy; productCount: number }

export async function saveTag(input: { id?: string; name: string; copy?: TermCopyInput }, userId: string): Promise<TaxonomyResult<{ id: string }>> {
  const parsed = tagSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const data = parsed.data
  const nameNormalized = normalised(data.name)
  const masters = await getProductMasterMap()
  let written: 'created' | 'updated' | null = null
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string }>> => {
    written = null
    if (data.id) await lockRows(tx, 'product_tags', [data.id], 'NO KEY UPDATE')
    let current = data.id ? await tx.productTag.findUnique({ where: { id: data.id } }) : null
    if (data.id && !current) return refuse('not_found', 'There is no such tag.')
    const holder = await tx.productTag.findUnique({ where: { nameNormalized } })
    if (holder && holder.id !== current?.id) {
      // The same create sent again finds what it made.
      const same = !data.id && holder.name === data.name && mergeCopy(holder.copy as TermCopy, data.copy).changed.length === 0
      if (!same) return refuse('name_taken', `There is already a tag named ${holder.name}.`)
      current = holder
    }
    const { copy, changed } = mergeCopy((current?.copy ?? {}) as TermCopy, data.copy)
    const renamed = current?.name !== data.name
    if (current && !renamed && changed.length === 0) return { ok: true, value: { id: current.id } }
    const held = heldByWoo(masters, !current || renamed, changed)
    if (held) return held
    const slug = await takenSlug(tx, 'product_tags', copy, current?.id)
    if (slug) return refuse('slug_taken', `Another tag already uses the slug ${slug}.`)
    const values = { name: data.name, nameNormalized, copy: copy as Prisma.InputJsonValue }
    const saved = current ? await tx.productTag.update({ where: { id: current.id }, data: values }) : await tx.productTag.create({ data: values })
    written = current ? 'updated' : 'created'
    return { ok: true, value: { id: saved.id } }
  }))
  if (result.ok && written) await log({ entityType: 'SETTING', entityId: result.value.id, action: written, description: `Saved product tag: ${data.name}`, userId })
  return result
}

export async function deleteTag(tagId: string, userId: string): Promise<TaxonomyResult<void>> {
  const held = await taxonomyHeld()
  if (held) return held
  let deleted: string | null = null
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    if ((await lockRows(tx, 'product_tags', [String(tagId)], 'UPDATE')).length === 0) return done
    const used = await tx.productTagLink.count({ where: { tagId } })
    if (used > 0) return refuse('in_use', `Not deleted: the tag is in use by ${products(used)}.`)
    deleted = (await tx.productTag.delete({ where: { id: tagId } })).name
    return done
  })
  if (deleted !== null) await log({ entityType: 'SETTING', entityId: tagId, action: 'deleted', description: `Deleted product tag: ${deleted}`, userId })
  return result
}

/** The product's tags become exactly these. */
export async function setProductTags(args: { productId: string; tagIds: string[]; userId: string }): Promise<TaxonomyResult<void>> {
  const parsed = z.object({ productId: id, tagIds: idList, userId: id }).safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, userId } = parsed.data
  const tagIds = [...new Set(parsed.data.tagIds)].sort()
  const held = await taxonomyHeld()
  if (held) return held
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    changed = false
    const found = await lockRows(tx, 'product_tags', tagIds, 'KEY SHARE')
    if ((await lockRows(tx, 'products', [productId], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    if (found.length !== tagIds.length) return refuse('invalid', 'One of the tags does not exist.')
    const stored = (await tx.productTagLink.findMany({ where: { productId }, select: { tagId: true } })).map((row) => row.tagId).sort()
    if (stored.join() === tagIds.join()) return done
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
