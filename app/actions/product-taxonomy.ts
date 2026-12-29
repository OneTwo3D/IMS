'use server'

import { revalidatePath } from 'next/cache'

import { requirePermission } from '@/lib/auth/server'
import { deleteAttribute as deleteAttributeService, deleteAttributeValue as deleteAttributeValueService, listAttributes as listAttributesService, saveAttribute as saveAttributeService, saveAttributeValue as saveAttributeValueService, setProductAttributes as setProductAttributesService, type AttributeAssignmentInput, type AttributeInput, type AttributeValueInput } from '@/lib/domain/product-master/taxonomy/attributes'
import { deleteBrand as deleteBrandService, listBrands as listBrandsService, saveBrand as saveBrandService, setProductBrand as setProductBrandService } from '@/lib/domain/product-master/taxonomy/brands'
import { getCategoryCopies as getCategoryCopiesService, removeCategoryCopy as removeCategoryCopyService, saveCategoryCopy as saveCategoryCopyService, setProductCategories as setProductCategoriesService, productCategoriesOf } from '@/lib/domain/product-master/taxonomy/categories'
import { deleteTag as deleteTagService, listTags as listTagsService, saveTag as saveTagService, setProductTags as setProductTagsService } from '@/lib/domain/product-master/taxonomy/tags'
import type { ShopLocale } from '@/lib/domain/product-master/copy/types'
import { productTaxonomyOf } from '@/lib/domain/product-master/taxonomy/of-product'
import { listProductCategoryNodes } from '@/lib/products/categories'
import type { TaxonomyResult } from '@/lib/domain/product-master/taxonomy/common'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

/**
 * The taxonomy's screens and editor. Each action needs inventory.edit and is not found while the product editor is switched off; the services judge who masters the data.
 */
async function guarded<T>(run: (userId: string) => Promise<TaxonomyResult<T>>): Promise<TaxonomyResult<T>> {
  const session = await requirePermission('inventory.edit')
  if (!(await isProductEditorEnabled())) return { ok: false, code: 'not_found', message: 'Not found.' }
  return run(session.user.id)
}

/** What the screen says it showed arrives from the browser: anything but a list of ids is refused, not thrown on. */
const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((each) => typeof each === 'string')
const NOT_A_LOADED_STATE = { ok: false, code: 'invalid', message: 'Not saved: what the screen showed was not sent in a form that can be read. Load the page again.' } as const

async function change<T>(run: (userId: string) => Promise<TaxonomyResult<T>>): Promise<TaxonomyResult<T>> {
  const result = await guarded(run)
  if (result.ok) revalidatePath('/inventory', 'layout')
  return result
}

const read = <T>(run: () => Promise<T>) => guarded<T>(async () => ({ ok: true, value: await run() }))

export async function listBrands() {
  return read(() => listBrandsService())
}
export async function saveBrand(input: Parameters<typeof saveBrandService>[0]) {
  return change((userId) => saveBrandService(input, userId))
}
export async function deleteBrand(brandId: string) {
  return change((userId) => deleteBrandService(String(brandId), userId))
}
/** `loaded`: the brand the screen showed. Where the stored one is another by now, nothing is written. */
export async function setProductBrand(productId: string, brandId: string | null, loaded: string | null) {
  return change((userId) => setProductBrandService(String(productId), brandId === null ? null : String(brandId), userId, 'person', loaded ? String(loaded) : null))
}

export async function listTags() {
  return read(() => listTagsService())
}
export async function saveTag(input: Parameters<typeof saveTagService>[0]) {
  return change((userId) => saveTagService(input, userId))
}
export async function deleteTag(tagId: string) {
  return change((userId) => deleteTagService(String(tagId), userId))
}
/** `loaded`: the tags the screen showed, as for the brand. */
export async function setProductTags(productId: string, tagIds: string[], loaded: string[]) {
  return change(async (userId) => (isIds(loaded) ? setProductTagsService({ productId, tagIds, userId, expected: loaded }) : NOT_A_LOADED_STATE))
}

/** `loaded`: the categories the screen showed. Where the stored ones are others by now, nothing is written. */
export async function setProductCategories(productId: string, categoryIds: string[], primaryCategoryId: string | null, loaded: { categoryIds: string[]; primaryCategoryId: string | null }) {
  return change(async (userId) => {
    if (!isIds(loaded?.categoryIds)) return NOT_A_LOADED_STATE
    const expected = { categoryIds: loaded.categoryIds, primaryCategoryId: loaded.primaryCategoryId ? String(loaded.primaryCategoryId) : null }
    return setProductCategoriesService({ productId, categoryIds, primaryCategoryId, userId, expected })
  })
}
/** The product's categories and every category there is, with its path: what the product editor shows. */
export async function getProductCategories(productId: string) {
  return read(async () => ({ categories: (await listProductCategoryNodes()).map(({ id, path }) => ({ id, path })), ...(await productCategoriesOf(String(productId))) }))
}
export async function getCategoryCopies(categoryId: string) {
  return read(() => getCategoryCopiesService(String(categoryId)))
}
export async function saveCategoryCopy(input: Parameters<typeof saveCategoryCopyService>[0]) {
  return change((userId) => saveCategoryCopyService(input, userId))
}

export async function removeCategoryCopy(categoryId: string, locale: ShopLocale) {
  return change((userId) => removeCategoryCopyService(String(categoryId), locale, userId))
}

export async function listAttributes() {
  return read(() => listAttributesService())
}
export async function saveAttribute(input: AttributeInput) {
  return change((userId) => saveAttributeService(input, userId))
}
export async function deleteAttribute(attributeId: string) {
  return change((userId) => deleteAttributeService(String(attributeId), userId))
}
export async function saveAttributeValue(input: AttributeValueInput) {
  return change((userId) => saveAttributeValueService(input, userId))
}
export async function deleteAttributeValue(valueId: string) {
  return change((userId) => deleteAttributeValueService(String(valueId), userId))
}
/** `loaded`: what the screen showed of the attributes named, as for the brand. */
export async function setProductAttributes(productId: string, assignments: AttributeAssignmentInput[], loaded: AttributeAssignmentInput[]) {
  return change((userId) => setProductAttributesService(String(productId), assignments, userId, 'person', loaded ?? (null as never)))
}
/** The product's brand, tags and attributes, and what there is to choose from: what the webshop tab shows. */
export async function getProductTaxonomy(productId: string) {
  return read(() => productTaxonomyOf(String(productId)))
}
