import { db } from '@/lib/db'
import { webshopStatus } from '@/lib/products/lifecycle'
import { mastersIn } from '../settings'
import { lockProductRow } from './service'
import type { CopyResult } from './types'

/**
 * THE FACTS ABOUT A PRODUCT'S PAGE THAT A PERSON SETS: hiding it from the webshop, and what a discontinued product does. Written under the product's lock, past Prisma on purpose so that the
 * product's `updatedAt` (the scanner feed, an open CSV edit) does not move. The same values again write nothing.
 */

const NO_PRODUCT = { ok: false, code: 'not_found', message: 'There is no such product.' } as const

/**
 * A person's decision (R282), a field of its own beside the import's mark that the shop does not show a product: the import never touches it, and clearing it does not take the other off.
 * Who and since when are kept; hiding again what is hidden keeps the first.
 */
export async function setHiddenByPerson(args: { productId: string; hidden: boolean; userId: string; now: Date }): Promise<CopyResult<{ changed: boolean }>> {
  const { productId, hidden, userId, now } = args
  return db.$transaction(async (tx): Promise<CopyResult<{ changed: boolean }>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const changed = hidden
      ? await tx.$executeRaw`UPDATE "products" SET "hidden_by_person_at" = ${now}, "hidden_by_person_id" = ${userId} WHERE "id" = ${productId} AND "hidden_by_person_at" IS NULL`
      : await tx.$executeRaw`UPDATE "products" SET "hidden_by_person_at" = NULL, "hidden_by_person_id" = NULL WHERE "id" = ${productId} AND "hidden_by_person_at" IS NOT NULL`
    return { ok: true, value: { changed: changed > 0 } }
  })
}

/** Whether the shop's lists and searches name the product; its page is there either way. A field of the group `content`, which the import writes while WooCommerce masters it. */
export async function setCatalogueVisible(args: { productId: string; shown: boolean }): Promise<CopyResult<{ changed: boolean }>> {
  const { productId, shown } = args
  return db.$transaction(async (tx): Promise<CopyResult<{ changed: boolean }>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { catalogueVisible: true } })
    if (current.catalogueVisible === shown) return { ok: true, value: { changed: false } }
    if ((await mastersIn(tx)).content !== 'ims') return { ok: false, code: 'not_master', message: 'Not saved: WooCommerce is still the master of whether shop lists show the product (group content).' }
    await tx.$executeRaw`UPDATE "products" SET "catalogueVisible" = ${shown} WHERE "id" = ${productId}`
    return { ok: true, value: { changed: true } }
  })
}

export const DISCONTINUED_RULES = ['keep', 'redirect', 'gone'] as const
export type DiscontinuedRule = (typeof DISCONTINUED_RULES)[number]

/** `rule` null: not discontinued, and no successor. A field of the group `content`. */
export async function setDiscontinued(args: { productId: string; rule: DiscontinuedRule | null; successorProductId: string | null }): Promise<CopyResult<{ changed: boolean }>> {
  const { productId, rule } = args
  if (rule !== null && !DISCONTINUED_RULES.includes(rule)) return { ok: false, code: 'invalid', message: 'The rule is keep, redirect, gone or nothing.' }
  const successor = rule === null ? null : args.successorProductId
  if (successor === productId) return { ok: false, code: 'invalid', message: 'A product cannot be its own successor.' }
  if (rule === 'redirect' && successor === null) return { ok: false, code: 'invalid', message: 'A redirect needs a successor.' }
  return db.$transaction(async (tx): Promise<CopyResult<{ changed: boolean }>> => {
    // Both rows, in id order: two products set to redirect to each other at the same moment would else not see one another.
    let found = false
    for (const id of [productId, ...(successor === null ? [] : [successor])].sort()) {
      const locked = await lockProductRow(tx, id)
      if (id === productId) found = locked
    }
    if (!found) return NO_PRODUCT
    const current = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { discontinuedRule: true, successorProductId: true } })
    if (current.discontinuedRule === rule && current.successorProductId === successor) return { ok: true, value: { changed: false } }
    if ((await mastersIn(tx)).content !== 'ims') return { ok: false, code: 'not_master', message: 'Not saved: WooCommerce is still the master of the discontinued rule and the successor (group content).' }
    if (successor !== null) {
      const chosen = await tx.product.findUnique({ where: { id: successor }, select: { lifecycleStatus: true, ownLifecycleStatus: true } })
      if (!chosen) return { ok: false, code: 'invalid', message: 'There is no product with the id of the successor.' }
      // Only a new one is judged: a successor that was stored before its status changed stays, and its rule can still be changed.
      const hidden = successor === current.successorProductId ? null : webshopStatus(chosen).hidden
      if (hidden) return { ok: false, code: 'invalid', message: `Not saved: the successor is ${hidden === 'COMPONENT' ? 'a Component' : 'archived'} in the IMS, and the webshop does not show it.` }
    }
    if (rule === 'redirect' && (await tx.product.count({ where: { id: successor!, discontinuedRule: 'redirect', successorProductId: productId } })) > 0) {
      return { ok: false, code: 'invalid', message: 'The successor redirects to this product: two products cannot redirect to each other.' }
    }
    await tx.$executeRaw`UPDATE "products" SET "discontinuedRule" = ${rule}, "successorProductId" = ${successor} WHERE "id" = ${productId}`
    return { ok: true, value: { changed: true } }
  })
}
