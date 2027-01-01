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

const linkWhere = ({ connector, kind, externalTermId }: TermLink) => ({ connector_kind_externalTermId: { connector, kind, externalTermId } })
const elsewhere = ({ kind, externalTermId }: TermLink) => refuse('conflict', `The ${kind} term ${externalTermId} of the shop is linked to another ${kind}.`)

/**
 * A link written inside the caller's transaction, for a row the caller holds: first whether it may be made (a refusal, so that nothing else is written either), then the function that writes it.
 * Linked like this already, it writes nothing. A term that is linked to another row is refused: a link is how a renamed term is still found, so it does not move by itself.
 */
export async function prepareLink(tx: Prisma.TransactionClient, link: TermLink): Promise<TaxonomyResult<() => Promise<boolean>>> {
  const { connector, kind, locale, externalTermId, imsId } = link
  if (!connector || !externalTermId) return refuse('invalid', 'A link names a connector and a term of the shop.')
  const current = await tx.shoppingTermLink.findUnique({ where: linkWhere(link) })
  if (current && current.imsId !== imsId) return elsewhere(link)
  return {
    ok: true,
    value: async () => {
      if (current?.locale === locale) return false
      if (current) await tx.shoppingTermLink.update({ where: { id: current.id }, data: { locale } })
      else await tx.shoppingTermLink.create({ data: { connector, kind, locale, externalTermId, imsId } })
      return true
    },
  }
}

export async function linkTerm(link: TermLink): Promise<TaxonomyResult<{ written: boolean }>> {
  const { kind, imsId } = link
  const save = () => transaction(async (tx: Prisma.TransactionClient): Promise<TaxonomyResult<{ written: boolean }>> => {
    // Held against deletion until the link is committed: the delete then waits, and its trigger sees the link.
    if ((await lockRows(tx, TABLE[kind], [imsId], 'KEY SHARE')).length === 0) return refuse('not_found', `The ${kind} to link is not there.`)
    const prepared = await prepareLink(tx, link)
    return prepared.ok ? { ok: true, value: { written: await prepared.value() } } : prepared
  })
  try {
    return await save()
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error
    return save()
  }
}

/** Takes these terms off the row they are linked to: a term renamed away from a value it shared with another (R300). */
export async function unlinkTerms(args: { connector: string; kind: TermLinkKind; externalTermIds: readonly string[]; imsId: string }): Promise<void> {
  const { connector, kind, imsId } = args
  await db.shoppingTermLink.deleteMany({ where: { connector, kind, imsId, externalTermId: { in: [...args.externalTermIds] } } })
}

/**
 * Removes the links of terms the shop no longer has, so that a term deleted and made again is not refused for ever. `externalTermIds` is the COMPLETE list of the shop's terms of these
 * kinds and `total` the number the shop says there are: where the two differ (a page missing, a term refused), or the list is empty, nothing is removed. Called by nothing yet.
 */
export async function removeLinksOfGoneTerms(args: { connector: string; kinds: readonly Exclude<TermLinkKind, 'attribute'>[]; externalTermIds: readonly string[]; total: number }): Promise<TaxonomyResult<{ removed: number }>> {
  const { connector, kinds, total } = args
  // An attribute is linked by its taxonomy name, which no list of terms holds: every such link would go.
  if (kinds.some((kind) => !TERM_KINDS.includes(kind) || (kind as TermLinkKind) === 'attribute')) return refuse('invalid', 'Only links of brands, tags, categories and values are removed by a list of terms.')
  const present = [...new Set(args.externalTermIds)]
  if (present.length === 0 || present.length !== total) return refuse('conflict', `No link removed: ${present.length} terms received of ${total}.`)
  const { count } = await db.shoppingTermLink.deleteMany({ where: { connector, kind: { in: [...kinds] }, externalTermId: { notIn: present } } })
  return { ok: true, value: { removed: count } }
}
