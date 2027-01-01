import { createHash } from 'node:crypto'

import { db } from '@/lib/db'
import { PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { copyFieldsSchema, fieldsOf, changedSourceFields, heldByPerson, saveMachineDraft, sourceHashOf } from '../copy/service'
import { SOURCE_LOCALE, type CopyFields, type ProposedMediaText, type ShopLocale } from '../copy/types'
import { getProductMasterMap } from '../settings'
import { releaseSpend, reserveSpend, settleSpend } from './budget'
import { inputTokensUpperBound, TranslateFailure, type TranslateClient, type TranslateRequest } from './client'
import { GLOSSARY_KEEP, systemPrompt, type TargetLocale } from './glossary'
import { attributeTexts, decodeEntities, maskForTranslation, nestingDiffers, replaceAttributeTexts, splitAtBlocks, tokenFailures, unmask, type MaskWords, type Token } from './mask'
import { forgetRefusal, readMemory, readRefusals, writeMemory, writeRefusal } from './memory'
import { checkText, checkTranslation, linksReordered, type QaCode, type QaField, type QaFinding } from './qa'
import { getTranslationConfig, translationSwitchesOn, type TranslationConfig } from './settings'

/**
 * ONE MACHINE DRAFT OF ONE PRODUCT IN ONE LANGUAGE (docs/product-master.md). The result always waits IN_REVIEW for a person; nothing here approves or publishes.
 *
 * The product's text is DATA: it is masked, sent as a field of its own, and what comes back is taken only for the parts that were asked for, checked against the tokens that were sent, and
 * sanitised like any description. Every call is paid for in advance out of the day's budget (budget.ts), and what was paid for is remembered (memory.ts) also where the draft cannot be saved.
 */
export type DraftFailureCode = 'switch_off' | 'locked' | 'no_source' | 'not_approved' | 'not_master' | 'not_configured' | 'settings_unreadable' | 'not_found' | 'conflict' | 'budget_spent' | 'model_error' | 'stopped' | 'busy'
export type DraftResult =
  | { ok: true; state: 'IN_REVIEW' | 'APPROVED' | 'DRAFT'; unchanged: boolean; fromMemory: number; fromModel: number; findings: QaFinding[] }
  /**
   * `tooLarge`: of `budget_spent`, one call of this product costs more than the whole day's budget. `spent`: of `budget_spent`, this draft had already paid for a call. `why`: of `stopped`,
   * the deadline, the caller's stop test, the cap of calls or the lost lock of this copy; nothing is written, and what was paid for is remembered.
   */
  | { ok: false; code: DraftFailureCode; message: string; tooLarge?: boolean; spent?: boolean; why?: 'time' | 'stop' | 'calls' | 'copy_lock' }

/** Masked characters sent together; a longer single part goes alone. */
const BATCH_CHARS = 6000
/** The most calls one draft makes, the second asking included. A text that needs more is finished by a later draft, from the memory. */
export const MAX_CALLS = 24
/**
 * No call is started, and nothing reserved for it, with less time than this left: one that is cut off has an unknown outcome and stays booked at its highest cost. How long a real call takes is
 * not measured yet, so this is set generously.
 */
export const MIN_CALL_MS = 90_000

type Field = QaField
type Part = { field: Field; row?: number; mediaId?: string; where?: string; source: string; masked: string; tokens: Token[]; html: boolean; max: number }
/** A picture that has an English alt text, or a download that has an English title, and none in the language drafted. */
type MediaText = { mediaId: string; field: 'alt' | 'title'; source: string }
/** `remembered`: refused before, so not asked this time. */
type Outcome = { masked: string } | { failed: QaCode; remembered?: true }
type Failure = Extract<DraftResult, { ok: false }>

const failure = (code: DraftFailureCode, message: string): Failure => ({ ok: false, code, message })
const DETAIL: Partial<Record<QaCode, string>> = {
  placeholder_lost: 'The answer lost a placeholder. This part stays English.',
  placeholder_invented: 'The answer invented a placeholder. This part stays English.',
  html_changed: 'The answer added markup, a link or a character that is not allowed. This part stays English.',
  too_long: 'The translation is too long for the field. This part stays English.',
  empty: 'There was no translation. This part stays English.',
}
/** Said with a finding whose part was refused by an earlier draft: a draft asked for anew does ask it. */
const NOT_ASKED = ' It was refused before and was not asked again this time.'
/** The findings that belong to a part left in English, which its unchanged text still carries. */
const KEPT_CODES = new Set<QaCode>(['placeholder_lost', 'placeholder_invented', 'html_changed', 'too_long', 'empty'])

const unitKey = (part: Part): string => JSON.stringify([part.masked, part.html, part.max])

/** Why a translated part cannot be used, or null. */
function refusalOf(part: Part, target: string): QaCode | null {
  if (target.trim() === '') return 'empty'
  const [token] = tokenFailures(part.masked, target, part.html)
  if (token) return token
  const back = unmask(target, part.tokens)
  if (!back.ok || back.text.length > part.max) return 'too_long'
  return part.html && nestingDiffers(part.source, back.text) ? 'html_changed' : null
}

const stopped = (why: 'time' | 'stop' | 'calls' | 'copy_lock'): Failure => ({ ok: false, code: 'stopped', why, message: 'The draft was stopped before it was finished. Nothing was saved.' })

type Limits = { clock: () => Date; timer: () => number; deadline?: number; stop?: () => boolean; copyLockLost?: () => boolean; onUnbooked?: () => void }

/** A failure to book is passed over: the reservation then stands, which is the higher figure, and a paid answer is not lost. */
async function book(entry: () => Promise<void>, onUnbooked: (() => void) | undefined): Promise<void> {
  try {
    await entry()
  } catch {
    // The reservation stays.
    onUnbooked?.()
  }
}

/** The service, with every call reserved and settled, and the draft's limits looked at before each. */
function paidCaller(client: TranslateClient, config: TranslationConfig, locale: TargetLocale, { clock, timer, deadline, stop, copyLockLost, onUnbooked }: Limits) {
  let calls = 0
  return async (parts: readonly Part[]): Promise<{ ok: true; targets: (string | null)[] } | Failure> => {
    // Its own word: the caller's stop is about the caller's run, this is about one copy.
    if (copyLockLost?.()) return stopped('copy_lock')
    if (stop?.()) return stopped('stop')
    const left = deadline === undefined ? undefined : deadline - timer()
    if (left !== undefined && left < MIN_CALL_MS) return stopped('time')
    if (calls >= MAX_CALLS) return stopped('calls')
    const chars = parts.reduce((sum, part) => sum + part.masked.length, 0)
    const request: TranslateRequest = {
      system: systemPrompt(locale),
      segments: parts.map((part, index) => ({ id: `s${index + 1}`, text: part.masked })),
      locale,
      maxOutputTokens: Math.min(32_000, Math.max(8000, 4000 + 2 * chars)),
      ...(left === undefined ? {} : { timeoutMs: left }),
    }
    const reserved = await reserveSpend({ now: clock(), inputTokens: inputTokensUpperBound(request), outputTokens: request.maxOutputTokens, prices: config, budgetUsd: config.budgetUsd })
    if (!reserved.ok) {
      return { ok: false, code: 'budget_spent', message: 'The translation budget of today does not hold this call.', spent: calls > 0, ...(reserved.why === 'too_large' ? { tooLarge: true } : {}) }
    }
    calls += 1
    let answer
    try {
      answer = await client(request)
    } catch (error) {
      // Nothing of the error is passed on: it may hold the key or the request.
      const kind = error instanceof TranslateFailure ? error.kind : 'unknown'
      if (kind === 'refused' || kind === 'not_configured') await book(() => releaseSpend(reserved.reservation), onUnbooked)
      const usage = error instanceof TranslateFailure ? error.usage : undefined
      if (kind === 'unusable' && usage) await book(() => settleSpend(reserved.reservation, usage, config), onUnbooked)
      if (kind === 'not_configured') return failure('not_configured', 'The translation service did not accept the key or the model.')
      // Cut off by the draft's own deadline, not by a fault of the service.
      if (kind === 'unknown' && deadline !== undefined && timer() >= deadline) return stopped('time')
      return failure('model_error', `The translation service gave no usable answer (${kind}).`)
    }
    await book(() => settleSpend(reserved.reservation, answer, config), onUnbooked)
    // Only the ids that were asked for, each once: an id given twice says nothing.
    const targets = request.segments.map(({ id }) => {
      const given = answer.segments.filter((segment) => segment.id === id)
      return given.length === 1 ? given[0]!.text : null
    })
    return { ok: true, targets }
  }
}

async function lackingMediaTexts(productId: string, locale: TargetLocale): Promise<MediaText[]> {
  const rows = await db.productMedia.findMany({ where: { productId }, orderBy: [{ kind: 'desc' }, { position: 'asc' }, { id: 'asc' }], select: { id: true, kind: true, alt: true, title: true } })
  return rows.flatMap((row) => {
    const field = row.kind === 'image' ? 'alt' : 'title'
    const texts = row[field] as Partial<Record<ShopLocale, string>>
    const source = texts[SOURCE_LOCALE]
    return source && !texts[locale] ? [{ mediaId: row.id, field, source }] : []
  })
}

/** The parts of the English copy in the fields to translate, and of the picture texts the language lacks. */
function partsOf(english: CopyFields, wanted: (field: Field) => boolean, words: MaskWords, media: readonly MediaText[]) {
  const parts: Part[] = []
  /** A text as it will be put together again: strings stay as they are, numbers name a part. */
  const assemble = (field: Field, text: string, html: boolean, max: number, row?: number, where?: string): (string | number)[] =>
    (html ? splitAtBlocks(text) : [text]).flatMap((piece, index, pieces) => {
      const place = pieces.length > 1 ? `Part ${index + 1} of ${pieces.length}` : where
      const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(piece)!
      const { text: masked, tokens } = maskForTranslation(body!, words)
      if (!/\p{L}/u.test(decodeEntities(masked.replace(/⟦\d+⟧/g, ' ')))) return [piece]
      parts.push({ field, ...(row === undefined ? {} : { row }), ...(place ? { where: place } : {}), source: body!, masked, tokens, html, max })
      return [lead!, parts.length - 1, trail!]
    })
  type Text = { plan: (string | number)[]; attributes: Map<string, (string | number)[]> }
  const text = (field: Field, value: string, html: boolean, max: number, row?: number, where?: string): Text => ({
    plan: assemble(field, value, html, max, row, where),
    attributes: new Map(html ? attributeTexts(value).map((shown) => [shown, assemble(field, shown, false, 2000, undefined, 'Picture text')]) : []),
  })
  const plain = (field: Field, value: string | null, max: number, row?: number, where?: string) => (value !== null && wanted(field) ? text(field, value, false, max, row, where) : null)
  const rich = (field: Field, value: string | null) => (value !== null && wanted(field) ? text(field, value, true, 1_000_000) : null)
  const plans = {
    name: plain('name', english.name, 500),
    shortDescription: rich('shortDescription', english.shortDescription),
    description: rich('description', english.description),
    specs: wanted('specs') ? english.specs.map((row, index) => ({ label: plain('specs', row.label, 200, index + 1, 'Label')!, value: plain('specs', row.value, 2000, index + 1, 'Value')! })) : null,
    titleOverride: plain('seo.titleOverride', english.seo.titleOverride, 500),
    seoDescription: plain('seo.description', english.seo.description, 2000),
  }
  const pictures = media.map((each) => {
    const from = parts.length
    const plan = assemble(each.field, each.source, false, 500)
    for (const part of parts.slice(from)) part.mediaId = each.mediaId
    return { ...each, plan }
  })
  return { parts, plans, pictures }
}

export type DraftRequest = {
  productId: string
  locale: TargetLocale
  client: TranslateClient
  /** The time of each reservation; the machine's clock unless a test gives another. */
  clock?: () => Date
  /** Everything anew, past the memory. */
  fresh?: boolean
  /** The settings to use, where a run has read them; read here otherwise. */
  config?: TranslationConfig
  /** Only from an English copy that is approved, also when the draft is saved. The job asks for this; a person's own call may draft from English that is not. */
  approvedOnly?: boolean
  /** By `timer`: no call starts with less than MIN_CALL_MS left to it and none lasts beyond it. A draft given less than MIN_CALL_MS in all can never call. */
  deadline?: number
  /** What the deadline is measured by, in milliseconds; the machine's clock unless a test gives another. */
  timer?: () => number
  /** A call whose cost could not be booked: its reservation stays, the higher figure. */
  onUnbooked?: () => void
  /** Looked at before every call. */
  stop?: () => boolean
  /** A person asks for this copy: their own having set it to review or back to draft does not hold it (copy/service.ts heldByPerson). */
  asked?: boolean
  /** The version of the copy that was on the asker's screen: refused (`conflict`) before any call where it has moved on. */
  expectedVersion?: number
}

/**
 * One draft of one copy at a time, whoever asks: a second would pay for the same texts. The lock is tried once: two copies that happen to share a number refuse each other with `busy`.
 * Whether it is still held is looked at before every call.
 */
export async function draftTranslation(request: DraftRequest): Promise<DraftResult> {
  const id = createHash('sha256').update(`${request.productId}:${request.locale}`).digest().readInt32BE(0)
  const lock = await acquirePinnedAdvisoryLockOrNull(id, PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE)
  if (!lock) return failure('busy', 'A draft of this translation is already being made.')
  try {
    return await draftUnderLock(request, () => lock.lost)
  } finally {
    await lock.release()
  }
}

async function draftUnderLock({ productId, locale, client, clock = () => new Date(), fresh = false, config, approvedOnly = false, deadline, timer = Date.now, stop, onUnbooked, asked: byPerson = false, expectedVersion }: DraftRequest, copyLockLost: () => boolean): Promise<DraftResult> {
  if (!(await translationSwitchesOn(db))) return failure('switch_off', 'Machine translation is switched off.')
  const product = await db.product.findUnique({ where: { id: productId }, select: { sku: true, variants: { select: { sku: true } } } })
  if (!product) return failure('not_found', 'There is no such product.')
  if ((await getProductMasterMap()).translations !== 'ims') return failure('not_master', 'WooCommerce is still the master of translations.')
  const copyOf = (language: string) => db.productCopy.findUnique({ where: { productId_locale: { productId, locale: language } } })
  const source = await copyOf(SOURCE_LOCALE)
  if (!source) return failure('no_source', 'There is no English copy to translate.')
  if (approvedOnly && source.state !== 'APPROVED') return failure('not_approved', 'The English copy is not approved.')
  const english = fieldsOf(source)
  const englishHash = sourceHashOf(english)
  const current = await copyOf(locale)
  if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) return failure('conflict', 'The copy has changed since it was opened. Nothing was sent.')
  if (current && heldByPerson(current, englishHash, byPerson)) return failure('locked', 'A person holds this copy, so no machine draft replaces it.')
  if (current && !fresh && current.sourceHash === englishHash) {
    return { ok: true, state: current.state, unchanged: true, fromMemory: 0, fromModel: 0, findings: (current.findings ?? []) as QaFinding[] }
  }
  const configured = config ? { ok: true as const, config } : await getTranslationConfig()
  if (!configured.ok && configured.unreadable) return failure('settings_unreadable', 'The settings of machine translation could not be read.')
  if (!configured.ok) return failure('not_configured', `Machine translation is not set up: ${configured.missing.join(', ')}.`)

  // Which fields' English moved since the copy was drafted (R325); null: all of them are done anew.
  const changed = fresh || !current ? null : changedSourceFields(current.sourceParts, english)
  const wanted = (field: Field) => changed === null || changed.includes(field)
  const words: MaskWords = { keep: GLOSSARY_KEEP, skus: [product.sku, ...product.variants.map((variant) => variant.sku)] }
  const { parts, plans, pictures } = partsOf(english, wanted, words, await lackingMediaTexts(productId, locale))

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

  // What was refused twice before is not paid for again, unless the draft is asked for anew.
  const refusedBefore = fresh ? new Map<Part, string>() : await readRefusals(locale, configured.config.model, todo)
  for (const [part, code] of refusedBefore) outcomes.set(unitKey(part), { failed: code as QaCode, remembered: true })
  const asked = todo.filter((part) => !refusedBefore.has(part))

  const call = paidCaller(client, configured.config, locale, { clock, timer, deadline, stop, copyLockLost, onUnbooked })
  /** The parts in the calls they are sent in. */
  const batched = (list: readonly Part[]): Part[][] => {
    const batches: Part[][] = []
    let size = 0
    for (const part of list) {
      if (batches.length === 0 || size + part.masked.length > BATCH_CHARS) {
        batches.push([])
        size = 0
      }
      batches.at(-1)!.push(part)
      size += part.masked.length
    }
    return batches
  }
  /** Takes the answer for a part and remembers it where nothing at all was found. */
  const take = async (part: Part, target: string | null): Promise<void> => {
    const refusal = target === null ? 'empty' : refusalOf(part, target)
    if (refusal) {
      // Twice: remembered. Too long is not asked twice. `empty` is a fault of the answer (also a part left out or given twice), not of the text.
      if (refusal !== 'empty' && outcomes.has(unitKey(part))) await writeRefusal(locale, configured.config.model, part, refusal)
      outcomes.set(unitKey(part), { failed: refusal })
      return
    }
    outcomes.set(unitKey(part), { masked: target! })
    if (fresh) await forgetRefusal(locale, configured.config.model, part)
    const back = unmask(target!, part.tokens)
    if (back.ok && !(part.html && linksReordered(part.source, back.text)) && checkText({ source: part.source, target: back.text, locale, glossary: words, max: part.max }).length === 0) {
      await writeMemory(locale, [{ masked: part.masked, target: target! }])
    }
  }
  const ask = async (list: readonly Part[]): Promise<Failure | null> => {
    for (const batch of batched(list)) {
      const answered = await call(batch)
      if (!answered.ok) return answered
      for (const [index, part] of batch.entries()) await take(part, answered.targets[index]!)
    }
    return null
  }
  const first = await ask(asked)
  if (first) return first
  // The failed ones once more, together; too long is not the token check, and another try would not shorten it.
  const second = await ask(asked.filter((part) => {
    const outcome = outcomes.get(unitKey(part))!
    return 'failed' in outcome && outcome.failed !== 'too_long'
  }))
  if (second) return second

  const failed: QaFinding[] = []
  // wms-connector-boundary-ok: 2026-12-31: the translated text of a product put together again
  const put = (plan: (string | number)[]): string => plan.map((piece) => {
    if (typeof piece === 'string') return piece
    const part = parts[piece]!
    const outcome = outcomes.get(unitKey(part))!
    if ('failed' in outcome) {
      failed.push({ field: part.field, ...(part.row === undefined ? {} : { row: part.row }), ...(part.mediaId ? { mediaId: part.mediaId } : {}), code: outcome.failed, detail: `${part.where ? `${part.where}: ` : ''}${DETAIL[outcome.failed]!}${outcome.remembered ? NOT_ASKED : ''}` })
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

  // A proposal only where the text was translated: one that stays English is no proposal, and its finding says why.
  const proposals: ProposedMediaText[] = []
  const proposalFindings: QaFinding[] = []
  for (const { mediaId, field, source, plan } of pictures) {
    const used = plan.filter((piece): piece is number => typeof piece === 'number')
    const before = failed.length
    const text = put(plan)
    if (used.length === 0 || failed.length > before) continue
    proposals.push({ mediaId, field, source, text })
    proposalFindings.push(...checkText({ source, target: text, locale, glossary: words }).map((problem) => ({ field, mediaId, ...problem })))
  }

  const carried = changed === null ? [] : ((current!.findings ?? []) as QaFinding[]).filter((finding) => !finding.mediaId && !wanted(finding.field) && KEPT_CODES.has(finding.code))
  const seen = new Set<string>()
  const findings = [...failed, ...carried, ...checkTranslation(english, made.data, locale, words), ...proposalFindings].filter((finding) => {
    const key = JSON.stringify([finding.field, finding.row, finding.mediaId, finding.code, finding.detail])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const { name, shortDescription, description, specs, seo } = made.data
  const saved = await saveMachineDraft({
    productId, locale, sent: english, findings, mediaTexts: proposals, approvedOnly, asked: byPerson, expectedVersion: current?.version ?? 0,
    text: { name, shortDescription, description, specs, titleOverride: seo.titleOverride, seoDescription: seo.description },
  })
  if (!saved.ok) return failure(saved.code === 'invalid' ? 'model_error' : saved.code, saved.message)
  return { ok: true, state: 'IN_REVIEW', unchanged: false, fromMemory, fromModel: asked.length, findings }
}
