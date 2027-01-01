'use server'

import { revalidatePath } from 'next/cache'

import { requirePermission } from '@/lib/auth/server'
import type { PublicationPlan, Published } from '@/lib/domain/product-master/copy/publish'
import type { CopyFields, CopyResult, LocaleTexts, ProductCopyView, ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { DiscontinuedRule } from '@/lib/domain/product-master/copy/visibility'
import {
  approveProductCopy,
  changeDiscontinued,
  confirmTranslationChecked as markChecked,
  getProductEditor as readEditor,
  hideByPerson, showInShopLists,
  publishByPerson,
  readPublicationPlan,
  returnCopyToDraft as returnToDraft,
  saveProductCopy as saveByPerson,
  submitProductCopy,
  readTakeOffPlan,
  takeLanguageOffPublication as takeOff,
  unlockProductCopy,
  type ProductEditor,
} from '@/lib/domain/product-master/editor'
import type { TakenOff, TakeOffPlan } from '@/lib/domain/product-master/copy/publish'
import { deleteProductMedia as removeMedia, setMediaTexts as writeMediaTexts } from '@/lib/domain/product-master/media/store'
import type { SeoFinding } from '@/lib/domain/product-master/seo/checks'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

/**
 * THE PRODUCT EDITOR'S ACTIONS. Each needs `inventory.edit` and answers `not_found` while `product_editor_enabled` is off. Who acts is the session's user, never a value of the request, and
 * what a request holds is taken as data of the types named: the services check it.
 */

async function guarded<T>(run: (userId: string) => Promise<CopyResult<T>>): Promise<CopyResult<T>> {
  const session = await requirePermission('inventory.edit')
  if (!(await isProductEditorEnabled())) return { ok: false, code: 'not_found', message: 'Not found.' }
  return run(session.user.id)
}

async function change<T>(run: (userId: string) => Promise<CopyResult<T>>): Promise<CopyResult<T>> {
  const result = await guarded(run)
  if (result.ok) revalidatePath('/inventory', 'layout')
  return result
}

const version = (value: unknown) => Number(value)
type CopyRef = { productId: string; locale: ShopLocale; expectedVersion: number }
const ref = (input: CopyRef) => ({ productId: String(input?.productId), locale: String(input?.locale) as ShopLocale, expectedVersion: version(input?.expectedVersion) })

export async function getProductEditor(productId: string): Promise<CopyResult<ProductEditor>> {
  return guarded(() => readEditor(String(productId)))
}

export async function saveProductCopy(input: CopyRef & { fields: CopyFields; sourceHash?: string | null }): Promise<CopyResult<ProductCopyView>> {
  return change((userId) => saveByPerson({ ...ref(input), fields: input?.fields, sourceHash: input?.sourceHash, userId }))
}

export async function submitCopyForReview(input: CopyRef): Promise<CopyResult<ProductCopyView>> {
  return change((userId) => submitProductCopy({ ...ref(input), userId }))
}

export async function approveCopy(input: CopyRef & { sourceHash?: string | null }): Promise<CopyResult<ProductCopyView & { warnings: SeoFinding[] }>> {
  return change((userId) => approveProductCopy({ ...ref(input), sourceHash: input?.sourceHash, userId }))
}

export async function returnCopyToDraft(input: CopyRef): Promise<CopyResult<ProductCopyView>> {
  return change((userId) => returnToDraft({ ...ref(input), userId }))
}

/** A person ticked "checked against the English text": `sourceHash` is the English text that was on their screen. */
export async function confirmTranslationChecked(input: CopyRef & { sourceHash: string | null }): Promise<CopyResult<ProductCopyView>> {
  return change((userId) => markChecked({ ...ref(input), sourceHash: input?.sourceHash ?? null, userId }))
}

export async function unlockProductCopyForImport(input: CopyRef): Promise<CopyResult<ProductCopyView>> {
  return change((userId) => unlockProductCopy({ ...ref(input), userId }))
}

const idsOf = (productIds: string | string[]) => (Array.isArray(productIds) ? productIds : [productIds]).map(String)

/** What publishing these would put out now. Writes nothing. */
export async function getPublicationPlan(productIds: string | string[]): Promise<CopyResult<PublicationPlan[]>> {
  return guarded(() => readPublicationPlan(idsOf(productIds)))
}

/** One product, or several that have to be published together (products whose addresses were exchanged). `expected`: each product's token from the plan that was shown; without it nothing is published. */
export async function publishProductAction(productIds: string | string[], expected: Record<string, string>): Promise<CopyResult<Published[]>> {
  const shown = Object.fromEntries(Object.entries(expected ?? {}).map(([id, token]) => [id, String(token)]))
  return change((userId) => publishByPerson(idsOf(productIds), userId, new Date(), shown))
}

const takeOffOf = (input: { productId: string; locale: ShopLocale }) => ({ productId: String(input?.productId), locale: String(input?.locale) as ShopLocale })

/** What taking this language off would publish at the same time, and the token to take it off with. Writes nothing. */
export async function getTakeOffPlan(input: { productId: string; locale: ShopLocale }): Promise<CopyResult<TakeOffPlan>> {
  return guarded(() => readTakeOffPlan(takeOffOf(input)))
}

/**
 * Takes a language (not English) off the published page: its copy becomes a draft and the rest is published. `also`: what else the new publication changed. `expected`: the token of the plan that
 * was shown; where what would be published is no longer that, nothing is written (R298).
 */
export async function takeLanguageOffPublication(input: { productId: string; locale: ShopLocale; expected: string }): Promise<CopyResult<TakenOff>> {
  return change((userId) => takeOff({ ...takeOffOf(input), expected: String(input?.expected ?? ''), userId, now: new Date() }))
}

export async function setProductHidden(productId: string, hidden: boolean): Promise<CopyResult<{ changed: boolean }>> {
  return change((userId) => hideByPerson(String(productId), hidden === true, userId, new Date()))
}

export async function setShownInShopLists(productId: string, shown: boolean): Promise<CopyResult<{ changed: boolean }>> {
  return change((userId) => showInShopLists(String(productId), shown === true, userId))
}

export async function setDiscontinuedRule(input: { productId: string; rule: DiscontinuedRule | null; successorProductId?: string | null }): Promise<CopyResult<{ changed: boolean }>> {
  return change((userId) => changeDiscontinued({ productId: String(input?.productId), rule: input?.rule ?? null, successorProductId: input?.successorProductId ? String(input.successorProductId) : null, userId }))
}

export async function deleteProductMedia(productId: string, mediaId: string): Promise<CopyResult<void>> {
  return change((userId) => removeMedia(String(productId), String(mediaId), userId))
}

/** `expectedVersion`: the version of the pictures and downloads that was read (the editor's `media.version`). */
export async function setMediaTexts(input: { productId: string; mediaId: string; alt?: LocaleTexts; title?: LocaleTexts; expectedVersion: number }): Promise<CopyResult<{ changed: string[] }>> {
  return change((userId) => writeMediaTexts({ productId: String(input?.productId), mediaId: String(input?.mediaId), alt: input?.alt, title: input?.title, expectedVersion: version(input?.expectedVersion), userId }))
}
