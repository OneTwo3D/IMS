import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getProductMasterMap } from '../settings'
import { done, heldByWoo, id, invalid, lockRows, log, name, normalised, products, refuse, settle, taxonomyHeld, transaction, type TaxonomyResult } from './common'
import { mergeCopy, takenSlug, termCopySchema, type TermCopy, type TermCopyInput } from './terms'

/** BRANDS. `logoMediaKey` is filled by nothing yet: the media store holds pictures of products only. */
const brandSchema = z.object({ id: id.optional(), name, copy: termCopySchema })

export type BrandView = { id: string; name: string; copy: TermCopy; productCount: number }

export async function saveBrand(input: { id?: string; name: string; copy?: TermCopyInput }, userId: string): Promise<TaxonomyResult<{ id: string }>> {
  const parsed = brandSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const data = parsed.data
  const nameNormalized = normalised(data.name)
  const masters = await getProductMasterMap()
  let written: 'created' | 'updated' | null = null
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string }>> => {
    written = null
    if (data.id) await lockRows(tx, 'brands', [data.id], 'NO KEY UPDATE')
    let current = data.id ? await tx.brand.findUnique({ where: { id: data.id } }) : null
    if (data.id && !current) return refuse('not_found', 'There is no such brand.')
    const holder = await tx.brand.findUnique({ where: { nameNormalized } })
    if (holder && holder.id !== current?.id) {
      // The same create sent again finds what it made.
      const same = !data.id && holder.name === data.name && mergeCopy(holder.copy as TermCopy, data.copy).changed.length === 0
      if (!same) return refuse('name_taken', `There is already a brand named ${holder.name}.`)
      current = holder
    }
    const { copy, changed } = mergeCopy((current?.copy ?? {}) as TermCopy, data.copy)
    const renamed = current?.name !== data.name
    if (current && !renamed && changed.length === 0) return { ok: true, value: { id: current.id } }
    const held = heldByWoo(masters, !current || renamed, changed)
    if (held) return held
    const slug = await takenSlug(tx, 'brands', copy, current?.id)
    if (slug) return refuse('slug_taken', `Another brand already uses the slug ${slug}.`)
    const values = { name: data.name, nameNormalized, copy: copy as Prisma.InputJsonValue }
    const saved = current ? await tx.brand.update({ where: { id: current.id }, data: values }) : await tx.brand.create({ data: values })
    written = current ? 'updated' : 'created'
    return { ok: true, value: { id: saved.id } }
  }))
  if (result.ok && written) await log({ entityType: 'SETTING', entityId: result.value.id, action: written, description: `Saved brand: ${data.name}`, userId })
  return result
}

export async function deleteBrand(brandId: string, userId: string): Promise<TaxonomyResult<void>> {
  const held = await taxonomyHeld()
  if (held) return held
  let deleted: string | null = null
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    if ((await lockRows(tx, 'brands', [String(brandId)], 'UPDATE')).length === 0) return done
    const used = await tx.product.count({ where: { brandId } })
    if (used > 0) return refuse('in_use', `Not deleted: the brand is in use by ${products(used)}.`)
    deleted = (await tx.brand.delete({ where: { id: brandId } })).name
    return done
  })
  if (deleted !== null) await log({ entityType: 'SETTING', entityId: brandId, action: 'deleted', description: `Deleted brand: ${deleted}`, userId })
  return result
}

export async function setProductBrand(productId: string, brandId: string | null, userId: string): Promise<TaxonomyResult<void>> {
  if (brandId !== null && !id.safeParse(brandId).success) return refuse('invalid', 'There is no such brand.')
  const held = await taxonomyHeld()
  if (held) return held
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    changed = false
    const found = brandId === null || (await lockRows(tx, 'brands', [brandId], 'SHARE')).length === 1
    if ((await lockRows(tx, 'products', [String(productId)], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    if (!found) return refuse('invalid', 'There is no such brand.')
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { brandId: true } })
    if (product.brandId === brandId) return done
    await tx.product.update({ where: { id: productId }, data: { brandId } })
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
