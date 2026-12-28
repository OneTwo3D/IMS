import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import type { ShopLocale } from '../copy/types'
import { lockRows, refuse, transaction, type TaxonomyResult } from '../taxonomy/common'

/**
 * WHICH TERM OF THE SHOP IS WHICH BRAND, TAG, CATEGORY, ATTRIBUTE OR VALUE (`ShoppingTermLink`). The import writes them; no screen or action does. A term of another language is its own term
 * in WooCommerce, so several links may name one row. An attribute is linked by its taxonomy name. A link goes when its row is deleted (database triggers).
 */
export const TERM_KINDS = ['brand', 'tag', 'category', 'attribute', 'value'] as const
export type TermLinkKind = (typeof TERM_KINDS)[number]

const TABLE = { brand: 'brands', tag: 'product_tags', category: 'product_categories', attribute: 'product_attributes', value: 'product_attribute_values' } as const

export type ExternalTerm = { locale: ShopLocale; externalTermId: string }
export type TermLink = ExternalTerm & { connector: string; kind: TermLinkKind; imsId: string }

/** The links of these shop terms, by external id; a term without one is not in the map. */
export async function readTermLinks(connector: string, kind: TermLinkKind, externalTermIds: readonly string[]): Promise<Map<string, { imsId: string; locale: string }>> {
  const rows = await db.shoppingTermLink.findMany({ where: { connector, kind, externalTermId: { in: [...externalTermIds] } } })
  return new Map(rows.map((row) => [row.externalTermId, { imsId: row.imsId, locale: row.locale }]))
}

/**
 * Links a shop term to a row of the IMS. Linked like this already, it writes nothing. A term that is linked to another row is refused: a link is how a renamed term is still found, so it does
 * not move by itself.
 */
export async function linkTerm(link: TermLink): Promise<TaxonomyResult<{ written: boolean }>> {
  const { connector, kind, locale, externalTermId, imsId } = link
  if (!connector || !externalTermId) return refuse('invalid', 'A link names a connector and a term of the shop.')
  const save = () => transaction(async (tx: Prisma.TransactionClient): Promise<TaxonomyResult<{ written: boolean }>> => {
    // Held against deletion until the link is committed: the delete then waits, and its trigger sees the link.
    if ((await lockRows(tx, TABLE[kind], [imsId], 'KEY SHARE')).length === 0) return refuse('not_found', `The ${kind} to link is not there.`)
    const current = await tx.shoppingTermLink.findUnique({ where: { connector_kind_externalTermId: { connector, kind, externalTermId } } })
    if (current && current.imsId !== imsId) return refuse('conflict', `The ${kind} term ${externalTermId} of the shop is linked to another ${kind}.`)
    if (current?.locale === locale) return { ok: true, value: { written: false } }
    if (current) await tx.shoppingTermLink.update({ where: { id: current.id }, data: { locale } })
    else await tx.shoppingTermLink.create({ data: { connector, kind, locale, externalTermId, imsId } })
    return { ok: true, value: { written: true } }
  })
  try {
    return await save()
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error
    return save()
  }
}
