import { db } from '@/lib/db'
import { copyFieldsSchema, fieldsOf, changedSourceFields, heldByPerson, saveMachineDraft, sourceHashOf } from '../copy/service'
import { SOURCE_LOCALE, type CopyFields } from '../copy/types'
import { getProductMasterMap } from '../settings'
import { releaseSpend, reserveSpend, settleSpend } from './budget'
import { inputTokensUpperBound, TranslateFailure, type TranslateClient, type TranslateRequest } from './client'
import { GLOSSARY_KEEP, systemPrompt, type TargetLocale } from './glossary'
import { attributeTexts, decodeEntities, maskForTranslation, replaceAttributeTexts, splitAtBlocks, tokenFailures, unmask, type MaskWords, type Token } from './mask'
import { readMemory, writeMemory } from './memory'
import { checkText, checkTranslation, type QaCode, type QaField, type QaFinding } from './qa'
import { getTranslationConfig, translationSwitchesOn, type TranslationConfig } from './settings'

/**
 * ONE MACHINE DRAFT OF ONE PRODUCT IN ONE LANGUAGE (docs/product-master.md). The result always waits IN_REVIEW for a person; nothing here approves or publishes.
 *
 * The product's text is DATA: it is masked, sent as a field of its own, and what comes back is taken only for the parts that were asked for, checked against the tokens that were sent, and
 * sanitised like any description. Every call is paid for in advance out of the day's budget (budget.ts), and what was paid for is remembered (memory.ts) also where the draft cannot be saved.
 */
export type DraftFailureCode = 'switch_off' | 'locked' | 'no_source' | 'not_master' | 'not_configured' | 'not_found' | 'conflict' | 'budget_spent' | 'model_error'
export type DraftResult =
  | { ok: true; state: 'IN_REVIEW' | 'APPROVED' | 'DRAFT'; unchanged: boolean; fromMemory: number; fromModel: number; findings: QaFinding[] }
  /** `tooLarge`: of `budget_spent`, one call of this product costs more than the whole day's budget. */
  | { ok: false; code: DraftFailureCode; message: string; tooLarge?: boolean }

/** Masked characters sent together; a longer single part goes alone. */
const BATCH_CHARS = 6000

type Field = QaField
type Part = { field: Field; row?: number; source: string; masked: string; tokens: Token[]; html: boolean; max: number }
type Outcome = { masked: string } | { failed: QaCode }
type Failure = Extract<DraftResult, { ok: false }>

const failure = (code: DraftFailureCode, message: string): Failure => ({ ok: false, code, message })
const DETAIL: Partial<Record<QaCode, string>> = {
  placeholder_lost: 'The answer lost a placeholder. This part stays English.',
  placeholder_invented: 'The answer invented a placeholder. This part stays English.',
  html_changed: 'The answer added markup, a link or a character that is not allowed. This part stays English.',
  too_long: 'The translation is too long for the field. This part stays English.',
  empty: 'There was no translation. This part stays English.',
}
/** The findings that belong to a part left in English, which its unchanged text still carries. */
const KEPT_CODES = new Set<QaCode>(['placeholder_lost', 'placeholder_invented', 'html_changed', 'too_long', 'empty'])

const unitKey = (part: Part): string => JSON.stringify([part.masked, part.html, part.max])

/** Why a translated part cannot be used, or null. */
function refusalOf(part: Part, target: string): QaCode | null {
  if (target.trim() === '') return 'empty'
  const [token] = tokenFailures(part.masked, target, part.html)
  if (token) return token
  const back = unmask(target, part.tokens)
  return back.ok && back.text.length <= part.max ? null : 'too_long'
}

/** The service, with every call reserved and settled. */
function paidCaller(client: TranslateClient, config: TranslationConfig, locale: TargetLocale, now: Date) {
  return async (parts: readonly Part[]): Promise<{ ok: true; targets: (string | null)[] } | Failure> => {
    const chars = parts.reduce((sum, part) => sum + part.masked.length, 0)
    const request: TranslateRequest = {
      system: systemPrompt(locale),
      segments: parts.map((part, index) => ({ id: `s${index + 1}`, text: part.masked })),
      locale,
      maxOutputTokens: Math.min(32_000, Math.max(8000, 4000 + 2 * chars)),
    }
    const reserved = await reserveSpend({ now, inputTokens: inputTokensUpperBound(request), outputTokens: request.maxOutputTokens, prices: config, budgetUsd: config.budgetUsd })
    if (!reserved.ok) {
      return { ok: false, code: 'budget_spent', message: 'The translation budget of today does not hold this call.', ...(reserved.why === 'too_large' ? { tooLarge: true } : {}) }
    }
    let answer
    try {
      answer = await client(request)
    } catch (error) {
      // Nothing of the error is passed on: it may hold the key or the request.
      const kind = error instanceof TranslateFailure ? error.kind : 'unknown'
      if (kind === 'refused' || kind === 'not_configured') await releaseSpend(reserved.reservation)
      if (kind === 'unusable' && error instanceof TranslateFailure && error.usage) await settleSpend(reserved.reservation, error.usage, config)
      if (kind === 'not_configured') return failure('not_configured', 'The translation service did not accept the key or the model.')
      return failure('model_error', `The translation service gave no usable answer (${kind}).`)
    }
    await settleSpend(reserved.reservation, answer, config)
    // Only the ids that were asked for, each once: an id given twice says nothing.
    const targets = request.segments.map(({ id }) => {
      const given = answer.segments.filter((segment) => segment.id === id)
      return given.length === 1 ? given[0]!.text : null
    })
    return { ok: true, targets }
  }
}

/** The parts of the English copy in the fields to translate. */
function partsOf(english: CopyFields, wanted: (field: Field) => boolean, words: MaskWords) {
  const parts: Part[] = []
  /** A text as it will be put together again: strings stay as they are, numbers name a part. */
  const assemble = (field: Field, text: string, html: boolean, max: number, row?: number): (string | number)[] =>
    (html ? splitAtBlocks(text) : [text]).flatMap((piece) => {
      const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(piece)!
      const { text: masked, tokens } = maskForTranslation(body!, words)
      if (!/\p{L}/u.test(decodeEntities(masked.replace(/⟦\d+⟧/g, ' ')))) return [piece]
      parts.push({ field, ...(row === undefined ? {} : { row }), source: body!, masked, tokens, html, max })
      return [lead!, parts.length - 1, trail!]
    })
  type Text = { plan: (string | number)[]; attributes: Map<string, (string | number)[]> }
  const text = (field: Field, value: string, html: boolean, max: number, row?: number): Text => ({
    plan: assemble(field, value, html, max, row),
    attributes: new Map(html ? attributeTexts(value).map((shown) => [shown, assemble(field, shown, false, 2000)]) : []),
  })
  const plain = (field: Field, value: string | null, max: number, row?: number) => (value !== null && wanted(field) ? text(field, value, false, max, row) : null)
  const rich = (field: Field, value: string | null) => (value !== null && wanted(field) ? text(field, value, true, 1_000_000) : null)
  const plans = {
    name: plain('name', english.name, 500),
    shortDescription: rich('shortDescription', english.shortDescription),
    description: rich('description', english.description),
    specs: wanted('specs') ? english.specs.map((row, index) => ({ label: plain('specs', row.label, 200, index + 1)!, value: plain('specs', row.value, 2000, index + 1)! })) : null,
    titleOverride: plain('seo.titleOverride', english.seo.titleOverride, 500),
    seoDescription: plain('seo.description', english.seo.description, 2000),
  }
  return { parts, plans }
}

export async function draftTranslation({ productId, locale, client, now, fresh = false }: { productId: string; locale: TargetLocale; client: TranslateClient; now: Date; fresh?: boolean }): Promise<DraftResult> {
  if (!(await translationSwitchesOn(db))) return failure('switch_off', 'Machine translation is switched off.')
  const product = await db.product.findUnique({ where: { id: productId }, select: { sku: true, variants: { select: { sku: true } } } })
  if (!product) return failure('not_found', 'There is no such product.')
  if ((await getProductMasterMap()).translations !== 'ims') return failure('not_master', 'WooCommerce is still the master of translations.')
  const copyOf = (language: string) => db.productCopy.findUnique({ where: { productId_locale: { productId, locale: language } } })
  const source = await copyOf(SOURCE_LOCALE)
  if (!source) return failure('no_source', 'There is no English copy to translate.')
  const english = fieldsOf(source)
  const englishHash = sourceHashOf(english)
  const current = await copyOf(locale)
  if (current && heldByPerson(current, englishHash)) return failure('locked', 'A person holds this copy, so no machine draft replaces it.')
  if (current && !fresh && current.sourceHash === englishHash) {
    return { ok: true, state: current.state, unchanged: true, fromMemory: 0, fromModel: 0, findings: (current.findings ?? []) as QaFinding[] }
  }
  const configured = await getTranslationConfig()
  if (!configured.ok) return failure('not_configured', `Machine translation is not set up: ${configured.missing.join(', ')}.`)

  // Which fields' English moved since the copy was drafted (R325); null: all of them are done anew.
  const changed = fresh || !current ? null : changedSourceFields(current.sourceParts, english)
  const wanted = (field: Field) => changed === null || changed.includes(field)
  const words: MaskWords = { keep: GLOSSARY_KEEP, skus: [product.sku, ...product.variants.map((variant) => variant.sku)] }
  const { parts, plans } = partsOf(english, wanted, words)

  const outcomes = new Map<string, Outcome>()
  const units = [...new Map(parts.map((part) => [unitKey(part), part])).values()]
  const remembered = fresh ? new Map<string, string>() : await readMemory(locale, units)
  let fromMemory = 0
  const todo = units.filter((part) => {
    const target = remembered.get(part.masked)
    if (target === undefined || refusalOf(part, target)) return true
    outcomes.set(unitKey(part), { masked: target })
    fromMemory += 1
    return false
  })

  const call = paidCaller(client, configured.config, locale, now)
  const batches: Part[][] = []
  let size = 0
  for (const part of todo) {
    if (batches.length === 0 || size + part.masked.length > BATCH_CHARS) {
      batches.push([])
      size = 0
    }
    batches.at(-1)!.push(part)
    size += part.masked.length
  }
  /** Takes the answer for a part and remembers it where nothing at all was found. */
  const take = async (part: Part, target: string | null): Promise<boolean> => {
    const refusal = target === null ? 'empty' : refusalOf(part, target)
    if (refusal) {
      outcomes.set(unitKey(part), { failed: refusal })
      return false
    }
    outcomes.set(unitKey(part), { masked: target! })
    const back = unmask(target!, part.tokens)
    if (back.ok && checkText({ source: part.source, target: back.text, locale, glossary: words, max: part.max }).length === 0) await writeMemory(locale, [{ masked: part.masked, target: target! }])
    return true
  }
  for (const batch of batches) {
    const answered = await call(batch)
    if (!answered.ok) return answered
    const again: Part[] = []
    for (const [index, part] of batch.entries()) if (!(await take(part, answered.targets[index]!))) again.push(part)
    // Once more, alone; too long is not the token check, and another try would not shorten it.
    for (const part of again) {
      if ((outcomes.get(unitKey(part)) as { failed: QaCode }).failed === 'too_long') continue
      const retried = await call([part])
      if (!retried.ok) return retried
      await take(part, retried.targets[0]!)
    }
  }

  const failed: QaFinding[] = []
  // wms-connector-boundary-ok: 2026-12-31: the translated text of a product put together again
  const put = (plan: (string | number)[]): string => plan.map((piece) => {
    if (typeof piece === 'string') return piece
    const part = parts[piece]!
    const outcome = outcomes.get(unitKey(part))!
    if ('failed' in outcome) {
      failed.push({ field: part.field, ...(part.row === undefined ? {} : { row: part.row }), code: outcome.failed, detail: DETAIL[outcome.failed]! })
      return part.source
    }
    const back = unmask(outcome.masked, part.tokens)
    return back.ok ? back.text : part.source
  }).join('')
  type Plan = NonNullable<typeof plans.name>
  const build = (plan: Plan): string => {
    const text = put(plan.plan)
    return plan.attributes.size === 0 ? text : replaceAttributeTexts(text, new Map([...plan.attributes].map(([shown, pieces]) => [shown, put(pieces)])))
  }
  // A field that was not translated again keeps the text of the copy; one the English leaves empty is empty.
  const kept = current ? fieldsOf(current) : null
  const field = <T,>(name: Field, plan: () => T, keep: (copy: CopyFields) => T): T => (wanted(name) ? plan() : keep(kept!))
  const made = copyFieldsSchema.safeParse({
    ...english,
    name: field('name', () => build(plans.name!), (copy) => copy.name),
    shortDescription: field('shortDescription', () => (plans.shortDescription ? build(plans.shortDescription) : null), (copy) => copy.shortDescription),
    description: field('description', () => (plans.description ? build(plans.description) : null), (copy) => copy.description),
    specs: field('specs', () => plans.specs!.map((row) => ({ label: build(row.label), value: build(row.value) })), (copy) => copy.specs),
    seo: {
      ...english.seo,
      titleOverride: field('seo.titleOverride', () => (plans.titleOverride ? build(plans.titleOverride) : null), (copy) => copy.seo.titleOverride),
      description: field('seo.description', () => (plans.seoDescription ? build(plans.seoDescription) : null), (copy) => copy.seo.description),
    },
  })
  if (!made.success) return failure('model_error', 'The answers do not make a copy that can be stored.')

  const carried = changed === null ? [] : ((current!.findings ?? []) as QaFinding[]).filter((finding) => !wanted(finding.field) && KEPT_CODES.has(finding.code))
  const seen = new Set<string>()
  const findings = [...failed, ...carried, ...checkTranslation(english, made.data, locale, words)].filter((finding) => {
    const key = `${finding.field} ${finding.row ?? ''} ${finding.code}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const { name, shortDescription, description, specs, seo } = made.data
  const saved = await saveMachineDraft({
    productId, locale, sent: english, findings, expectedVersion: current?.version ?? 0,
    text: { name, shortDescription, description, specs, titleOverride: seo.titleOverride, seoDescription: seo.description },
  })
  if (!saved.ok) return failure(saved.code === 'invalid' ? 'model_error' : saved.code, saved.message)
  return { ok: true, state: 'IN_REVIEW', unchanged: false, fromMemory, fromModel: units.length - fromMemory, findings }
}
