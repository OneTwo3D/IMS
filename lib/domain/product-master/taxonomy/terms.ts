import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { canonicalJson } from '@/lib/first-load/snapshot'
import { SHOP_LOCALES, type ShopLocale } from '../copy/types'
import { description, slugSchema, termSeo, EMPTY_TERM_SEO, oneLine } from './common'

/** THE PER LANGUAGE COPY OF A BRAND OR A TAG, held as one JSON object: a language that a save does not name stays, null removes it. */
export type TermSeo = { titleOverride: string | null; description: string | null; noindex: boolean; canonicalOverride: string | null; focusKeyphrase: string | null }
export type TermCopy = Partial<Record<ShopLocale, { name?: string; slug: string; description: string | null; seo: TermSeo }>>
export type TermCopyInput = Partial<Record<ShopLocale, { name?: string | null; slug: string; description?: string | null; seo?: TermSeo } | null>>

const entry = z.strictObject({
  name: z.string().nullable().optional(),
  slug: slugSchema,
  description: description.default(null),
  seo: termSeo.default(EMPTY_TERM_SEO),
}).transform(({ name, ...rest }, context) => {
  if (!name?.trim()) return rest
  const cleaned = oneLine.safeParse(name)
  if (cleaned.success) return { name: cleaned.data, ...rest }
  context.addIssue({ code: 'custom', path: ['name'], message: cleaned.error.issues[0]!.message })
  return z.NEVER
})

export const termCopySchema = z.partialRecord(z.enum(SHOP_LOCALES), entry.nullable()).default({})

export function mergeCopy(stored: TermCopy, named: z.output<typeof termCopySchema>): { copy: TermCopy; changed: ShopLocale[] } {
  const copy: TermCopy = { ...stored }
  const changed: ShopLocale[] = []
  for (const locale of SHOP_LOCALES) {
    const value = named[locale]
    if (value === undefined || canonicalJson(value) === canonicalJson(stored[locale] ?? null)) continue
    changed.push(locale)
    if (value === null) delete copy[locale]
    else copy[locale] = value
  }
  return { copy, changed }
}

/** The first language whose slug another brand (or tag) holds, or null. */
export async function takenSlug(tx: Prisma.TransactionClient, table: 'brands' | 'product_tags', copy: TermCopy, ownId: string | undefined): Promise<string | null> {
  for (const locale of SHOP_LOCALES) {
    const slug = copy[locale]?.slug
    if (!slug) continue
    const holders = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "${table}" WHERE ("copy" -> '${locale}' ->> 'slug') = $1 AND id <> $2 LIMIT 1`, slug, ownId ?? '')
    if (holders.length > 0) return slug
  }
  return null
}
