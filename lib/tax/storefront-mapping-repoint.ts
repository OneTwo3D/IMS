/**
 * THE OPERATOR STEP THAT RE-POINTS STOREFRONT TAX-RATE MAPPINGS (npm run tax:mapping-repoint).
 *
 * A mapping row names the IMS rate a WooCommerce rate id resolves to. When it names an inactive or re-key-replaced rate (lib/tax/storefront-mapping-readiness.ts lists them), the operator picks, per
 * WooCommerce rate, the ACTIVE IMS rate it should map to; this applies that choice. THE OWNER DECIDES THE TARGETS: nothing here chooses one.
 *
 *   planStorefrontMappingRepoint   PURE. The choices and a snapshot -> one row per choice, each either OK or REFUSED with a closed code, and a digest of what the operator saw.
 *   applyStorefrontMappingRepoint  WRITES, and only for the digest of the plan the operator saw. One transaction: the Xero tax-code lock, the mapping write lock, every target rate row locked FOR SHARE in ONE
 *                                  statement in id order, the chosen mapping rows locked FOR UPDATE (so a concurrent mapper or import write of the same row waits and is then seen), the plan re-made from
 *                                  what is locked and compared with the digest (the digest covers each row's CURRENT rate, so a row changed meanwhile refuses), then every row re-pointed through
 *                                  repointStorefrontTaxMapping (which clears the ownership stamp), and ONE ActivityLog row per mapping in the same transaction. All or nothing.
 *
 * A RE-POINT IS A SWAP OF A TRUE DUPLICATE. The target must be active, not replaced, sales-capable, and equal to the rate the mapping names now (or, when that rate was replaced by a re-key, to the END
 * of its replacement chain, so a mapping can be re-pointed at its own replacement) in Xero tax type, percentage, country (both global counts), reporting category, scheme posting type and compound
 * flag: the order import reads every one of them from the mapped rate. The first field that differs is named in the refusal.
 *
 * OPT-IN `acceptCategoryDifference` (--accept-category-difference) widens "true duplicate" by exactly two differences, each listed per row, covered by the digest and named in the activity-log row:
 *   (a) the source's reporting category is NULL and the target's is DOMESTIC;
 *   (b) the source has no country and the target is GB (a case-only difference in the country code is already equal).
 * Everything else still matches exactly (Xero tax type, percentage, scheme posting type, compound flag, target active), and a source or target reporting category of IOSS, VOEC or OSS is never accepted.
 *
 * A re-pointed row is UNADOPTED afterwards: run `npm run woo:tax-plan -- --adopt` to stamp it against the live store rate (that step reads WooCommerce and sends nothing).
 * Dry run is the default of the command; the library never writes unless `apply` is passed with the digest.
 */
import { createHash } from 'node:crypto'

import { Prisma } from '@/app/generated/prisma/client'
import { lockTaxCodeWrites } from '@/lib/tax/retired-tax-code-guard'
import { endOfReplacementChain, differingRateField, type MappingRateFact } from '@/lib/tax/storefront-mapping-readiness'
import { lockStorefrontMappingWrites, repointStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'

export const REPOINT_REFUSALS = {
  NO_SUCH_MAPPING: 'no WooCommerce mapping has this store rate id',
  TARGET_MISSING: 'the target IMS rate does not exist',
  TARGET_INACTIVE: 'the target IMS rate is inactive',
  TARGET_REPLACED: 'the target IMS rate was replaced by a tax re-key',
  TARGET_NOT_FOR_SALES: 'the target IMS rate is purchase-only or reverse charge',
  NOT_A_DUPLICATE: 'the target IMS rate is not a true duplicate of the rate the mapping names now (the differing field is named in the plan line), so the tax an invoice posts would change',
  DUPLICATE_CHOICE: 'the store rate id is chosen more than once',
  ALREADY_THERE: 'the mapping already names this rate (nothing to change)',
} as const
export type RepointRefusal = keyof typeof REPOINT_REFUSALS

export type RepointChoice = { externalTaxRateId: string; targetTaxRateId: string }
export type RepointRate = MappingRateFact
export type RepointMapping = { externalTaxRateId: string; externalName: string; taxRateId: string; storeIdentity?: string | null }
export type RepointRow = {
  externalTaxRateId: string
  externalName: string | null
  fromTaxRateId: string | null
  fromName: string | null
  toTaxRateId: string
  toName: string | null
  xeroTaxType: string | null
  /** The first field that differs from the rate the mapping names now, when refused as NOT_A_DUPLICATE. */
  differs: string | null
  /** With the opt-in: the differences from an exact duplicate this row was accepted with (empty for an exact duplicate). */
  accepted: string[]
  refusal: RepointRefusal | null
}
export type RepointPlan = { rows: RepointRow[]; digest: string; applicable: number; refused: number; acceptCategoryDifference: boolean }
export type RepointOptions = { acceptCategoryDifference?: boolean }

/** Reporting categories that feed the IOSS / VOEC / OSS scheme checks (lib/connectors/xero/scheme-posting-drift.ts): never a tolerated difference. */
const SCHEME_CATEGORIES = new Set(['IOSS', 'VOEC', 'OSS'])
const cat = (v: string | null | undefined): string => (v ?? '').trim().toUpperCase()
const country = (v: string | null | undefined): string => (v ?? '').trim().toUpperCase()

/**
 * The differences the opt-in accepts between `reference` (the rate the mapping names now, at the end of its chain) and `to`: null when the pair differs in anything else (then it is refused as before),
 * else the list (possibly empty, for an exact duplicate).
 */
export function acceptableRateDifferences(reference: RepointRate, to: RepointRate): string[] | null {
  if (SCHEME_CATEGORIES.has(cat(reference.reportingCategory)) || SCHEME_CATEGORIES.has(cat(to.reportingCategory))) return differingRateField(reference, to) === null ? [] : null
  const accepted: string[] = []
  let adjusted: RepointRate = reference
  if (cat(reference.reportingCategory) === '' && cat(to.reportingCategory) === 'DOMESTIC') {
    accepted.push('reporting category NULL -> DOMESTIC')
    adjusted = { ...adjusted, reportingCategory: to.reportingCategory }
  }
  if (country(reference.countryCode) === '' && country(to.countryCode) === 'GB') {
    accepted.push('country none -> GB')
    adjusted = { ...adjusted, countryCode: to.countryCode }
  }
  return differingRateField(adjusted, to) === null ? accepted : null
}

const ID = '[0-9A-Za-z_-]+'
/** `<woo id>=<ims rate id>` -> typed; null on a malformed one. */
export function parseRepointChoices(args: readonly string[]): RepointChoice[] | null {
  const out: RepointChoice[] = []
  for (const arg of args) {
    const m = new RegExp(`^(${ID})=(${ID})$`).exec(arg)
    if (m === null) return null
    out.push({ externalTaxRateId: m[1]!, targetTaxRateId: m[2]! })
  }
  return out
}

export function planStorefrontMappingRepoint(choices: readonly RepointChoice[], mappings: readonly RepointMapping[], rates: readonly RepointRate[], options: RepointOptions = {}): RepointPlan {
  const acceptCategoryDifference = options.acceptCategoryDifference === true
  const mappingBy = new Map(mappings.map((m) => [m.externalTaxRateId, m] as const))
  const rateBy = new Map(rates.map((r) => [r.id, r] as const))
  const seen = new Set<string>()
  const rows: RepointRow[] = choices.map((choice) => {
    const mapping = mappingBy.get(choice.externalTaxRateId) ?? null
    const from = mapping === null ? null : rateBy.get(mapping.taxRateId) ?? null
    const to = rateBy.get(choice.targetTaxRateId) ?? null
    let refusal: RepointRefusal | null = null
    let differs: string | null = null
    let accepted: string[] = []
    if (seen.has(choice.externalTaxRateId)) refusal = 'DUPLICATE_CHOICE'
    else if (mapping === null) refusal = 'NO_SUCH_MAPPING'
    else if (to === null) refusal = 'TARGET_MISSING'
    else if (to.replacedById !== null) refusal = 'TARGET_REPLACED'
    else if (!to.active) refusal = 'TARGET_INACTIVE'
    else if (to.reverseCharge || (to.usedFor !== 'BOTH' && to.usedFor !== 'SALES')) refusal = 'TARGET_NOT_FOR_SALES'
    else if (mapping.taxRateId === to.id) refusal = 'ALREADY_THERE'
    else {
      const reference = from === null ? null : endOfReplacementChain(from, rateBy) ?? from
      differs = reference === null ? 'Xero tax type' : differingRateField(reference, to)
      if (differs !== null && acceptCategoryDifference && reference !== null) {
        const tolerated = acceptableRateDifferences(reference, to)
        if (tolerated !== null) { accepted = tolerated; differs = null }
      }
      if (differs !== null) refusal = 'NOT_A_DUPLICATE'
    }
    seen.add(choice.externalTaxRateId)
    return {
      externalTaxRateId: choice.externalTaxRateId, externalName: mapping?.externalName ?? null,
      fromTaxRateId: mapping?.taxRateId ?? null, fromName: from?.name ?? null,
      toTaxRateId: choice.targetTaxRateId, toName: to?.name ?? null, xeroTaxType: to?.accountingTaxType ?? null, differs, accepted, refusal,
    }
  })
  // Without the flag the digest input is exactly what it was before the flag existed; with it, the flag and every accepted difference are covered.
  const base = rows.map((r) => [r.externalTaxRateId, r.fromTaxRateId, r.toTaxRateId, r.refusal, r.differs])
  const digestInput = acceptCategoryDifference ? { acceptCategoryDifference, rows: rows.map((r, i) => [...base[i]!, r.accepted]) } : base
  const digest = createHash('sha256').update(JSON.stringify(digestInput)).digest('hex')
  return { rows, digest, applicable: rows.filter((r) => r.refusal === null).length, refused: rows.filter((r) => r.refusal !== null).length, acceptCategoryDifference }
}

type Tx = {
  shoppingTaxRateMapping: { findMany(args: { where: { connector: string } }): Promise<RepointMapping[]> }
  taxRate: { findMany(args: { select: Record<string, true> }): Promise<Array<Omit<RepointRate, 'rate'> & { rate?: { toString(): string } | string }>> }
  $executeRaw: unknown
  $queryRaw(query: Prisma.Sql): Promise<unknown>
  activityLog: unknown
}
export type RepointDb = { $transaction<T>(fn: (tx: never) => Promise<T>): Promise<T> } & Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>

async function snapshot(client: Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>): Promise<{ mappings: RepointMapping[]; rates: RepointRate[] }> {
  const [mappings, rates] = await Promise.all([
    client.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' } }),
    client.taxRate.findMany({ select: { id: true, name: true, active: true, replacedById: true, accountingTaxType: true, usedFor: true, reverseCharge: true, rate: true, countryCode: true, reportingCategory: true, schemePostingTaxType: true, isCompound: true } }),
  ])
  return {
    mappings: mappings.map((m) => ({ externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, taxRateId: m.taxRateId, storeIdentity: m.storeIdentity ?? null })),
    rates: rates.map((r) => ({ ...r, rate: r.rate === undefined ? undefined : r.rate.toString() })) as RepointRate[],
  }
}

/** Read-only: the plan for the choices. */
export async function previewStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[], options: RepointOptions = {}): Promise<RepointPlan> {
  const { mappings, rates } = await snapshot(db)
  return planStorefrontMappingRepoint(choices, mappings, rates, options)
}

export type RepointApplyResult =
  | { outcome: 'APPLIED'; plan: RepointPlan; repointed: number }
  | { outcome: 'REFUSED'; code: 'NOTHING_CHOSEN' | 'PLAN_HAS_REFUSALS' | 'DIGEST_MISMATCH'; plan: RepointPlan }

/** Who ran the command, for the activity-log rows (the row's userId is null: there is no signed-in user). */
export type RepointOperator = { osUser: string; host: string } | null

/** Writes the plan whose digest the operator passed, or nothing. Any refused row refuses the whole run. */
export async function applyStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[], confirm: string, operator: RepointOperator = null, options: RepointOptions = {}): Promise<RepointApplyResult> {
  if (choices.length === 0) return { outcome: 'REFUSED', code: 'NOTHING_CHOSEN', plan: planStorefrontMappingRepoint([], [], [], options) }
  return db.$transaction(async (txNever) => {
    const tx = txNever as unknown as Tx
    // THE ORDER (tests/tax/storefront-mapping-lock-order-census.test.ts): the Xero tax-code lock, the mapping write lock, then the rate rows (every target in ONE statement, ascending id: the
    // documented multi-row order in lib/tax/writable-tax-rate.ts), then the chosen mapping rows.
    await lockTaxCodeWrites(tx)
    await lockStorefrontMappingWrites(tx as never)
    const targets = [...new Set(choices.map((c) => c.targetTaxRateId))]
    // FOR SHARE: enough to keep every target from being deactivated, replaced or recoded under the plan, and it neither queues behind nor blocks the order writers' own FOR SHARE.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM tax_rates WHERE id = ANY(${targets}::text[]) ORDER BY id FOR SHARE`)
    // The shared mapping lock does not exclude another mapping writer (the Sync-page mapper, an import): the row lock does. Its UPDATE waits for this commit, or has committed before the snapshot below.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM shopping_tax_rate_mappings WHERE connector = 'woocommerce' AND "externalTaxRateId" = ANY(${choices.map((c) => c.externalTaxRateId)}::text[]) ORDER BY id FOR UPDATE`)
    const { mappings, rates } = await snapshot(tx)
    const plan = planStorefrontMappingRepoint(choices, mappings, rates, options)
    if (plan.refused > 0) return { outcome: 'REFUSED' as const, code: 'PLAN_HAS_REFUSALS' as const, plan }
    if (plan.digest !== confirm) return { outcome: 'REFUSED' as const, code: 'DIGEST_MISMATCH' as const, plan }
    for (const row of plan.rows) {
      const key = { connector: 'woocommerce', externalTaxRateId: row.externalTaxRateId }
      await repointStorefrontTaxMapping(tx as never, key, row.toTaxRateId)
      await (tx.activityLog as { create(args: { data: Record<string, unknown> }): Promise<unknown> }).create({
        data: {
          userId: null, entityType: 'SETTING', entityId: null, tag: 'sync', level: 'INFO',
          action: 'storefront_tax_mapping_repointed',
          description: `WooCommerce tax rate ${row.externalTaxRateId} (${row.externalName ?? ''}) re-pointed from IMS rate "${row.fromName ?? ''}" to active rate "${row.toName ?? ''}" (Xero tax type ${row.xeroTaxType ?? ''}); ownership stamp cleared, adopt again${row.accepted.length > 0 ? `; accepted difference from an exact duplicate (--accept-category-difference): ${row.accepted.join('; ')}` : ''}`,
          metadata: { externalTaxRateId: row.externalTaxRateId, fromTaxRateId: row.fromTaxRateId, toTaxRateId: row.toTaxRateId, xeroTaxType: row.xeroTaxType, planDigest: plan.digest, operator, acceptCategoryDifference: plan.acceptCategoryDifference, acceptedDifferences: row.accepted },
        },
      })
    }
    return { outcome: 'APPLIED' as const, plan, repointed: plan.rows.length }
  })
}
