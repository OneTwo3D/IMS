import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'

import { getTranslationReview, listTranslationReviews } from '@/app/actions/product-translations'
import { AccessDenied } from '@/components/auth/access-denied'
import { ReviewScreen } from '@/components/inventory/translations/review-screen'
import { authorizePage } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { TARGET_LOCALES } from '@/lib/domain/product-master/translate/glossary'
import { translationSwitchesOn } from '@/lib/domain/product-master/translate/settings'

export const metadata: Metadata = { title: 'Translations' }
export const dynamic = 'force-dynamic'

const one = (value: string | string[] | undefined) => (typeof value === 'string' ? value : undefined)
const languageOf = (value: string | undefined) => TARGET_LOCALES.find((locale) => locale === value) ?? null

/** Where machine drafts are reviewed. Not found while `product_editor_enabled` or `product_translation_enabled` is off. */
export default async function TranslationsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await authorizePage('inventory.edit')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  // A switch that cannot be read is off.
  if (!(await translationSwitchesOn(db).catch(() => false))) notFound()
  const query = await searchParams
  const filter = { locale: languageOf(one(query.lang)), view: one(query.view) === 'sent_back' ? 'sent_back' as const : 'in_review' as const, page: Math.max(1, Math.trunc(Number(one(query.page) ?? 1)) || 1) }
  const list = await listTranslationReviews(filter)
  if (!list.ok) notFound()
  const open = one(query.open)
  const of = languageOf(one(query.of))
  const item = open && of ? await getTranslationReview({ productId: open, locale: of }) : null
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link className="underline" href="/inventory">Products</Link> / Translations</p>
        <h1 className="text-2xl font-semibold">Translations</h1>
        <p className="mt-1 text-sm text-muted-foreground">Machine drafts of product texts. A person approves each one; approving does not publish.</p>
      </div>
      <ReviewScreen list={list.value} filter={{ ...filter, page: list.value.page }} item={item?.ok ? item.value : null} gone={item !== null && !item.ok} />
    </div>
  )
}
