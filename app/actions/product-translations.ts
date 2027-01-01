'use server'

import { revalidatePath } from 'next/cache'

import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import type { ApprovedMediaText, CopyFields, CopyResult, ProductCopyView } from '@/lib/domain/product-master/copy/types'
import { approveProductCopy, returnCopyToDraft, saveProductCopy, submitProductCopy } from '@/lib/domain/product-master/editor'
import type { SeoFinding } from '@/lib/domain/product-master/seo/checks'
import { TARGET_LOCALES, type TargetLocale } from '@/lib/domain/product-master/translate/glossary'
import {
  draftTranslationAgain as draftAgain, getTranslationReview as readReview, listTranslationReviews as readList,
  type DraftAgainResult, type ReviewList, type ReviewView, type TranslationReview,
} from '@/lib/domain/product-master/translate/review'
import { translationSwitchesOn } from '@/lib/domain/product-master/translate/settings'

/**
 * THE TRANSLATION REVIEW SCREEN'S ACTIONS. Each needs `inventory.edit` and answers `not_found` while `product_editor_enabled` or `product_translation_enabled` is off. Who acts is the session's
 * user, never a value of the request, and what a request holds is taken as data of the types named. Only German, French and Spanish: nothing here writes the English copy.
 */

const OFF = { ok: false, code: 'not_found', message: 'Not found.' } as const
const NOT_A_LANGUAGE = { ok: false, code: 'invalid', message: 'This is not a language translations are made into.' } as const

async function userOf(): Promise<string | null> {
  const session = await requirePermission('inventory.edit')
  return (await translationSwitchesOn(db)) ? session.user.id : null
}

const isTarget = (value: unknown): value is TargetLocale => (TARGET_LOCALES as readonly unknown[]).includes(value)
type CopyRef = { productId: string; locale: TargetLocale; expectedVersion: number }
const ref = (input: CopyRef) => ({ productId: String(input?.productId), locale: input.locale, expectedVersion: Number(input?.expectedVersion) })

/** One change of one translation, by the user its action established: the switches, then the language, then the write; the pages are read anew where it wrote. */
async function change<R extends { ok: boolean }>(userId: string | null, input: CopyRef, run: (copy: CopyRef & { userId: string }) => Promise<R>): Promise<R | typeof OFF | typeof NOT_A_LANGUAGE> {
  if (!userId) return OFF
  if (!isTarget(input?.locale)) return NOT_A_LANGUAGE
  const result = await run({ ...ref(input), userId })
  if (result.ok) revalidatePath('/inventory', 'layout')
  return result
}

export async function listTranslationReviews(input: { locale?: string | null; view?: string; page?: number }): Promise<CopyResult<ReviewList>> {
  if (!(await userOf())) return OFF
  const view: ReviewView = input?.view === 'sent_back' ? 'sent_back' : 'in_review'
  return { ok: true, value: await readList({ locale: isTarget(input?.locale) ? input.locale : null, view, page: Number(input?.page ?? 1) }) }
}

export async function getTranslationReview(input: { productId: string; locale: string }): Promise<CopyResult<TranslationReview>> {
  if (!(await userOf())) return OFF
  if (!isTarget(input?.locale)) return NOT_A_LANGUAGE
  return readReview(String(input?.productId), input.locale)
}

/** `sourceHash`: the English text that was on the screen. `acceptFindings`: the approver has the open findings in front of them. `mediaTexts`: the proposed texts as they were on the screen. */
export async function approveTranslation(input: CopyRef & { sourceHash: string | null; acceptFindings?: boolean; mediaTexts?: ApprovedMediaText[] }): Promise<CopyResult<ProductCopyView & { warnings: SeoFinding[] }>> {
  const mediaTexts = (Array.isArray(input?.mediaTexts) ? input.mediaTexts.slice(0, 500) : [])
    .map((each) => ({ mediaId: String(each?.mediaId), field: each?.field === 'title' ? ('title' as const) : ('alt' as const), text: String(each?.text ?? '') }))
  return change(await userOf(), input, (copy) => approveProductCopy({ ...copy, sourceHash: input?.sourceHash ?? null, acceptFindings: input?.acceptFindings === true, mediaTexts }))
}

/** A person's own edit, saved as the editor saves it (which locks the copy), and sent on to review so that it stays on this screen. */
export async function saveTranslation(input: CopyRef & { fields: CopyFields; sourceHash: string | null }): Promise<CopyResult<ProductCopyView>> {
  return change(await userOf(), input, async (copy): Promise<CopyResult<ProductCopyView>> => {
    const saved = await saveProductCopy({ ...copy, fields: input?.fields, sourceHash: input?.sourceHash ?? null })
    if (!saved.ok || saved.value.version === copy.expectedVersion) return saved
    const sent = await submitProductCopy({ productId: copy.productId, locale: copy.locale, expectedVersion: saved.value.version, userId: copy.userId })
    // The text is saved whatever came of sending it on: the answer is the saved copy, and the page is read anew.
    return sent.ok ? sent : saved
  })
}

export async function sendTranslationBack(input: CopyRef): Promise<CopyResult<ProductCopyView>> {
  return change(await userOf(), input, (copy) => returnCopyToDraft(copy))
}

export async function draftTranslationAgain(input: CopyRef): Promise<DraftAgainResult | typeof OFF | typeof NOT_A_LANGUAGE> {
  return change(await userOf(), input, (copy) => draftAgain(copy))
}
