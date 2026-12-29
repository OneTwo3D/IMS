import { db } from '@/lib/db'
import { SOURCE_LOCALE, type ShopLocale } from '../copy/types'
import type { AttributeAssignmentInput, AttributeType } from './attributes'

/**
 * WHAT THE WEBSHOP TAB SHOWS OF ONE PRODUCT'S TAXONOMY: its brand, its tags and what it holds of the attributes, each with what there is to choose from. Lists name everything in
 * English only (R304); a text attribute's own text comes in every language it has.
 */
export type ProductTaxonomy = {
  brandId: string | null
  brands: { id: string; name: string }[]
  tagIds: string[]
  tags: { id: string; name: string }[]
  attributes: { id: string; label: string; type: AttributeType; unit: string | null; usedForVariations: boolean; values: { id: string; label: string }[] }[]
  /** What the product holds, in the shape a save takes. */
  held: AttributeAssignmentInput[]
  /** Under a parent: of an attribute used for variations it takes only the values the parent has, and cannot empty it. */
  variant: boolean
  parentHeld: { attributeId: string; valueId: string | null }[]
  /** The products that attributes link to, for their names. */
  linked: { id: string; sku: string; name: string }[]
}

const english = (labels: unknown, otherwise: string) => (labels as Partial<Record<ShopLocale, string>> | null)?.[SOURCE_LOCALE] ?? otherwise

export async function productTaxonomyOf(productId: string): Promise<ProductTaxonomy> {
  const product = await db.product.findUnique({ where: { id: productId }, select: { brandId: true, parentId: true, tagLinks: { select: { tagId: true } } } })
  const assignments = await db.productAttributeAssignment.findMany({
    where: { productId },
    orderBy: [{ attributeId: 'asc' }, { valueId: 'asc' }],
    select: { attributeId: true, valueId: true, text: true, number: true, yesNo: true, linkedProductId: true },
  })
  const linkedIds = assignments.flatMap((row) => row.linkedProductId ?? [])
  const [brands, tags, attributes, parentHeld, linked] = await Promise.all([
    db.brand.findMany({ orderBy: [{ nameNormalized: 'asc' }, { id: 'asc' }], select: { id: true, name: true } }),
    db.productTag.findMany({ orderBy: [{ nameNormalized: 'asc' }, { id: 'asc' }], select: { id: true, name: true } }),
    db.productAttribute.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }], include: { values: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } } }),
    product?.parentId ? db.productAttributeAssignment.findMany({ where: { productId: product.parentId }, select: { attributeId: true, valueId: true } }) : [],
    linkedIds.length > 0 ? db.product.findMany({ where: { id: { in: linkedIds } }, select: { id: true, sku: true, name: true } }) : [],
  ])
  return {
    brandId: product?.brandId ?? null,
    brands,
    tagIds: (product?.tagLinks ?? []).map((link) => link.tagId).sort(),
    tags,
    attributes: attributes.map((row) => ({
      id: row.id, label: english(row.label, row.code), type: row.type as AttributeType, unit: row.unit, usedForVariations: row.usedForVariations,
      values: row.values.map((value) => ({ id: value.id, label: english(value.label, value.code) })),
    })),
    held: assignments.map((row) => ({
      attributeId: row.attributeId,
      ...(row.valueId === null ? {} : { valueId: row.valueId }),
      ...(row.text === null ? {} : { text: row.text as Partial<Record<ShopLocale, string>> }),
      ...(row.number === null ? {} : { number: row.number.toFixed() }),
      ...(row.yesNo === null ? {} : { yesNo: row.yesNo }),
      ...(row.linkedProductId === null ? {} : { linkedProductId: row.linkedProductId }),
    })),
    variant: Boolean(product?.parentId),
    parentHeld,
    linked,
  }
}
